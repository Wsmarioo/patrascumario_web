import { json, readJson } from "./inquiries.js";
import { isContactSuppressed } from "./crm.js";
import { notifyEvent, retryPendingAndFailedNotifications } from "./notifications.js";

// M3: Modes accurately represent actual implemented behavior
export const AUTOMATION_MODES = new Set(["paused", "dry_run"]);

export async function getAutomationState(db) {
  const today = new Date().toISOString().slice(0, 10);
  const [{ results }, quotaRow] = await Promise.all([
    db.prepare("SELECT key, value, updated_at FROM automation_state").all(),
    db.prepare("SELECT used, cap FROM daily_quotas WHERE day_utc = ?").bind(today).first()
  ]);
  const state = {};
  for (const row of results) state[row.key] = row.value;
  state.daily_window = today;
  state.daily_used = String(quotaRow?.used ?? 0);
  if (quotaRow?.cap !== undefined) state.daily_cap = String(quotaRow.cap);
  return state;
}

async function acquireLock(db, name, ttlMs = 30_000) {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + ttlMs).toISOString();
  const token = crypto.randomUUID();
  const res = await db.prepare(
    `INSERT INTO automation_locks (name, lease_token, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       lease_token = excluded.lease_token,
       expires_at = excluded.expires_at
     WHERE automation_locks.expires_at <= ?`
  ).bind(name, token, expiresIso, nowIso).run();
  return res.meta?.changes ? token : null;
}

async function releaseLock(db, name, token) {
  await db.prepare("DELETE FROM automation_locks WHERE name = ? AND lease_token = ?").bind(name, token).run();
}

export async function runAutomationBatch(env, { trigger = "manual" } = {}) {
  if (!env.DB) return { status: "unavailable", processed: 0 };

  // H4: Atomic lock prevents overlapping batch execution
  const lockToken = await acquireLock(env.DB, "automation_batch");
  if (!lockToken) {
    return { status: "locked", processed: 0 };
  }

  try {
    const now = new Date().toISOString();
    const today = now.slice(0, 10);
    const state = await getAutomationState(env.DB);
    const mode = AUTOMATION_MODES.has(state.mode) ? state.mode : "dry_run";

    // M4: Retry owner notifications even if outreach automation is paused (governed by owner_notifications_enabled)
    const retryResult = await retryPendingAndFailedNotifications(env, { limit: 5 });

    if (mode === "paused") {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO automation_state (key, value, updated_at) VALUES ('last_run_at', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(now, now),
        env.DB.prepare("INSERT INTO automation_state (key, value, updated_at) VALUES ('last_run_status', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(`paused (${trigger})`, now)
      ]);
      return {
        status: "paused",
        mode,
        processed: 0,
        notifications_retried: retryResult.retried,
        notifications_succeeded: retryResult.succeeded
      };
    }

    const dailyCap = Math.max(1, Math.min(100, Number(state.daily_cap) || 10));
    await env.DB.prepare(
      `INSERT INTO daily_quotas (day_utc, used, cap) VALUES (?, 0, ?)
       ON CONFLICT(day_utc) DO UPDATE SET cap = excluded.cap`
    ).bind(today, dailyCap).run();

    // H2 & H4: Exclude suppressed contacts in SQL and order by last_automation_at to prevent candidate starvation
    const { results: candidates } = await env.DB.prepare(
      `SELECT l.id, l.business_name, l.contact_method, l.contact_value
       FROM leads l
       WHERE l.outreach_eligible = 1
         AND l.status = 'Qualified'
         AND l.contact_value != ''
         AND NOT EXISTS (
           SELECT 1 FROM suppressions s
           WHERE s.normalized_value = l.contact_value
             AND (
               s.channel = 'All'
               OR s.channel = l.contact_method
               OR (s.channel IN ('WhatsApp', 'Phone') AND l.contact_method IN ('WhatsApp', 'Phone'))
             )
         )
         AND NOT EXISTS (
           SELECT 1 FROM automation_actions a
           WHERE a.idempotency_key = ('outreach_dry_run:lead:' || l.id || ':' || ?)
         )
       ORDER BY l.last_automation_at ASC, l.qualification_score DESC, l.id ASC
       LIMIT 5`
    ).bind(today).all();

    let processed = 0;
    let quotaExhausted = false;

    for (const lead of candidates) {
      // H2: Re-check suppression immediately before any outbound/dry-run action
      if (await isContactSuppressed(env.DB, lead.contact_method, lead.contact_value)) {
        await env.DB.prepare(
          "UPDATE leads SET outreach_eligible = 0, eligibility_basis = 'suppressed', status = 'Opted Out', updated_at = ?, last_automation_at = ? WHERE id = ?"
        ).bind(now, now, lead.id).run();
        continue;
      }

      // H4: Atomic daily quota reservation per candidate
      const quotaRes = await env.DB.prepare(
        "UPDATE daily_quotas SET used = used + 1 WHERE day_utc = ? AND used < cap"
      ).bind(today).run();

      if (!quotaRes.meta?.changes) {
        quotaExhausted = true;
        break;
      }

      const idempotencyKey = `outreach_dry_run:lead:${lead.id}:${today}`;
      const actionRes = await env.DB.prepare(
        `INSERT OR IGNORE INTO automation_actions (created_at, idempotency_key, action_type, target_ref, mode, status, details)
         VALUES (?, ?, 'outreach_dry_run', ?, ?, 'dry_run', ?)`
      ).bind(
        now,
        idempotencyKey,
        `lead:${lead.id}`,
        mode,
        `Prepared ${lead.contact_method} draft candidate for ${lead.business_name} (dry-run only)`
      ).run();

      await env.DB.prepare("UPDATE leads SET last_automation_at = ? WHERE id = ?").bind(now, lead.id).run();

      if (actionRes.meta?.changes) {
        processed++;
      } else {
        // Refund reserved quota if idempotency key already existed concurrently
        await env.DB.prepare("UPDATE daily_quotas SET used = MAX(0, used - 1) WHERE day_utc = ?").bind(today).run();
      }
    }

    const updatedQuota = await env.DB.prepare("SELECT used, cap FROM daily_quotas WHERE day_utc = ?").bind(today).first();
    const statusLabel = quotaExhausted ? `quota_exhausted:${processed} (${trigger})` : `ok:${processed} (${trigger})`;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO automation_state (key, value, updated_at) VALUES ('last_run_at', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(now, now),
      env.DB.prepare("INSERT INTO automation_state (key, value, updated_at) VALUES ('last_run_status', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(statusLabel, now)
    ]);

    return {
      status: quotaExhausted ? "quota_exhausted" : "ok",
      mode,
      daily_used: updatedQuota?.used ?? 0,
      daily_cap: updatedQuota?.cap ?? dailyCap,
      processed,
      notifications_retried: retryResult.retried,
      notifications_succeeded: retryResult.succeeded
    };
  } finally {
    await releaseLock(env.DB, "automation_batch", lockToken);
  }
}

export async function automationApi(request, env, pathname) {
  if (!env.DB) return json({ error: "D1 binding unavailable" }, 503);

  if (pathname === "/api/admin/automation" && request.method === "GET") {
    const state = await getAutomationState(env.DB);
    const { results: notifications } = await env.DB.prepare(
      "SELECT * FROM notifications ORDER BY id DESC LIMIT 30"
    ).all();
    const { results: actions } = await env.DB.prepare(
      "SELECT * FROM automation_actions ORDER BY id DESC LIMIT 30"
    ).all();
    return json({ state, notifications, actions });
  }

  if (pathname === "/api/admin/automation" && request.method === "PATCH") {
    const input = await readJson(request);
    if (!input) return json({ error: "Invalid payload" }, 400);

    // M2: Validate ALL fields before persisting any change atomically
    const updates = [];
    if (input.mode !== undefined) {
      if (!AUTOMATION_MODES.has(input.mode)) return json({ error: "Invalid mode (allowed: paused, dry_run)" }, 400);
      updates.push(["mode", input.mode]);
    }
    if (input.daily_cap !== undefined) {
      const cap = Number(input.daily_cap);
      if (!Number.isInteger(cap) || cap < 1 || cap > 100) {
        return json({ error: "daily_cap must be integer 1..100" }, 400);
      }
      updates.push(["daily_cap", String(cap)]);
    }
    if (input.owner_notifications_enabled !== undefined) {
      if (typeof input.owner_notifications_enabled !== "boolean") {
        return json({ error: "owner_notifications_enabled must be boolean" }, 400);
      }
      updates.push(["owner_notifications_enabled", String(input.owner_notifications_enabled)]);
    }
    if (!updates.length) return json({ error: "No valid settings provided" }, 400);

    const now = new Date().toISOString();
    const today = now.slice(0, 10);
    const stmts = updates.map(([key, value]) =>
      env.DB.prepare(
        `INSERT INTO automation_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).bind(key, value, now)
    );
    const capUpdate = updates.find(([k]) => k === "daily_cap");
    if (capUpdate) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO daily_quotas (day_utc, used, cap) VALUES (?, 0, ?)
           ON CONFLICT(day_utc) DO UPDATE SET cap = excluded.cap`
        ).bind(today, Number(capUpdate[1]))
      );
    }
    await env.DB.batch(stmts);
    return json({ state: await getAutomationState(env.DB) });
  }

  if (pathname === "/api/admin/automation/run" && request.method === "POST") {
    const result = await runAutomationBatch(env, { trigger: "manual" });
    return json(result);
  }

  if (pathname === "/api/admin/notifications/test" && request.method === "POST") {
    const input = await readJson(request);
    const eventType = input?.event_type === "reply_received" ? "reply_received" : "inquiry_created";
    const label = typeof input?.label === "string" && input.label.trim() ? input.label.trim() : "Synthetic test";
    const dedupeKey = `manual:${eventType}:${crypto.randomUUID()}`;
    const result = await notifyEvent(env, { dedupeKey, eventType, label });
    return json(result);
  }

  return json({ error: "Not found" }, 404);
}
