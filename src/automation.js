import { json, readJson } from "./inquiries.js";
import { notifyEvent, retryFailedNotifications } from "./notifications.js";

export const AUTOMATION_MODES = new Set(["paused", "dry_run", "supervised"]);

export async function getAutomationState(db) {
  const { results } = await db.prepare("SELECT key, value, updated_at FROM automation_state").all();
  const state = {};
  for (const row of results) state[row.key] = row.value;
  return state;
}

async function setState(db, key, value, now) {
  await db.prepare(
    `INSERT INTO automation_state (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(key, String(value), now).run();
}

export async function runAutomationBatch(env, { trigger = "manual" } = {}) {
  if (!env.DB) return { status: "unavailable", processed: 0 };
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const state = await getAutomationState(env.DB);
  const mode = AUTOMATION_MODES.has(state.mode) ? state.mode : "dry_run";

  if (mode === "paused") {
    await setState(env.DB, "last_run_at", now, now);
    await setState(env.DB, "last_run_status", `paused (${trigger})`, now);
    return { status: "paused", mode, processed: 0 };
  }

  let dailyUsed = state.daily_window === today ? Number(state.daily_used) || 0 : 0;
  if (state.daily_window !== today) {
    await setState(env.DB, "daily_window", today, now);
    await setState(env.DB, "daily_used", "0", now);
  }
  const dailyCap = Math.max(1, Math.min(100, Number(state.daily_cap) || 10));

  const retryResult = await retryFailedNotifications(env, { limit: 5 });

  const remaining = Math.max(0, dailyCap - dailyUsed);
  const batchSize = Math.min(5, remaining);
  let processed = 0;

  if (batchSize > 0) {
    const { results: candidates } = await env.DB.prepare(
      `SELECT id, business_name, contact_method FROM leads
       WHERE outreach_eligible = 1 AND status = 'Qualified'
       ORDER BY qualification_score DESC, id ASC LIMIT ?`
    ).bind(batchSize).all();

    for (const lead of candidates) {
      const idempotencyKey = `outreach_dry_run:lead:${lead.id}:${today}`;
      const actionStatus = "dry_run";
      const res = await env.DB.prepare(
        `INSERT OR IGNORE INTO automation_actions (created_at, idempotency_key, action_type, target_ref, mode, status, details)
         VALUES (?, ?, 'outreach_dry_run', ?, ?, ?, ?)`
      ).bind(
        now,
        idempotencyKey,
        `lead:${lead.id}`,
        mode,
        actionStatus,
        `Prepared ${lead.contact_method} draft candidate for ${lead.business_name} (no live send)`
      ).run();

      if (res.meta?.changes) {
        processed++;
        dailyUsed++;
      }
    }
  }

  await setState(env.DB, "daily_used", String(dailyUsed), now);
  await setState(env.DB, "last_run_at", now, now);
  await setState(env.DB, "last_run_status", `ok:${processed} (${trigger})`, now);

  return {
    status: "ok",
    mode,
    daily_used: dailyUsed,
    daily_cap: dailyCap,
    processed,
    notifications_retried: retryResult.retried,
    notifications_succeeded: retryResult.succeeded
  };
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
    const now = new Date().toISOString();
    if (input.mode !== undefined) {
      if (!AUTOMATION_MODES.has(input.mode)) return json({ error: "Invalid mode" }, 400);
      await setState(env.DB, "mode", input.mode, now);
    }
    if (input.daily_cap !== undefined) {
      const cap = Number(input.daily_cap);
      if (!Number.isInteger(cap) || cap < 1 || cap > 100) {
        return json({ error: "daily_cap must be integer 1..100" }, 400);
      }
      await setState(env.DB, "daily_cap", String(cap), now);
    }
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
    const dedupeKey = `manual:${eventType}:${Date.now()}`;
    const result = await notifyEvent(env, { dedupeKey, eventType, label });
    return json(result);
  }

  return json({ error: "Not found" }, 404);
}
