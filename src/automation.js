import { json, readJson } from "./inquiries.js";
import { recordTestNotification } from "./notifications.js";

export const AUTOMATION_MODES = new Set(["paused", "dry_run"]);

export async function getAutomationState(db) {
  const { results } = await db.prepare("SELECT key,value FROM automation_state").all();
  const state = Object.fromEntries(results.map(row => [row.key,row.value]));
  const usage = await db.prepare(`SELECT date('now') AS day, count(*) AS used FROM automation_actions
    WHERE action_type='outreach_dry_run' AND created_at>=date('now') AND created_at<date('now','+1 day')`).first();
  return { ...state, daily_used: String(usage.used), daily_window: usage.day };
}

// SQLite serializes this complete decision and reservation as one write statement.
export const reserveActions = `INSERT OR IGNORE INTO automation_actions
  (created_at,idempotency_key,action_type,target_ref,mode,status,details,recipient_key)
  SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'outreach_dry_run:lead:'||l.id||':'||date('now'),
    'outreach_dry_run','lead:'||l.id,'dry_run','dry_run','Prepared '||l.contact_method||' draft candidate',
    l.contact_method||':'||l.contact_value
  FROM leads l
  WHERE (SELECT value FROM automation_state WHERE key='mode')='dry_run'
    AND l.status='Qualified' AND l.outreach_eligible=1 AND l.id NOT IN unsafe_approvals
    AND NOT EXISTS (SELECT 1 FROM automation_actions a WHERE
      a.idempotency_key='outreach_dry_run:lead:'||l.id||':'||date('now'))
    AND NOT EXISTS (SELECT 1 FROM automation_actions a WHERE a.recipient_key=l.contact_method||':'||l.contact_value
      AND substr(a.created_at,1,10)=date('now'))
  ORDER BY (SELECT max(a.created_at) FROM automation_actions a WHERE a.target_ref='lead:'||l.id),
    l.qualification_score DESC,l.id LIMIT (SELECT max(0,min(5,
    CAST((SELECT value FROM automation_state WHERE key='daily_cap') AS INTEGER)-count(*)))
    FROM automation_actions WHERE action_type='outreach_dry_run' AND created_at>=date('now') AND created_at<date('now','+1 day'))`;

export async function runAutomationBatch(env, { trigger = "manual" } = {}) {
  if (!env.DB) return { status: "unavailable", processed: 0 };

  const reservation = await env.DB.prepare(reserveActions).run();
  const state = await getAutomationState(env.DB);
  const processed = reservation.meta.changes;
  const status = state.mode === 'paused' ? 'paused' : Number(state.daily_used)>=Number(state.daily_cap) ? 'quota_exhausted' : 'ok';
  const now = new Date().toISOString();
  await env.DB.batch(['last_run_at','last_run_status'].map((key,i) => env.DB.prepare(
    'UPDATE automation_state SET value=?,updated_at=? WHERE key=?'
  ).bind(i ? `${status}:${processed} (${trigger})` : now, now, key)));
  return { status, processed, mode: state.mode, daily_cap:Number(state.daily_cap),daily_used:Number(state.daily_used) };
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
    const stmts = updates.map(([key, value]) =>
      env.DB.prepare(
        `INSERT INTO automation_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).bind(key, value, now)
    );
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
    const result = await recordTestNotification(env.DB,eventType,label);
    return json(result);
  }

  return json({ error: "Not found" }, 404);
}
