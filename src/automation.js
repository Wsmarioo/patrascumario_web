import { json, readJson } from "./inquiries.js";
import { recordTestNotification } from "./notifications.js";

export const AUTOMATION_MODES = new Set(["paused", "dry_run"]);
const BOOLEAN_FLAG_KEYS = [
  "owner_notifications_enabled",
  "discovery_enabled",
  "enrichment_enabled",
  "gmail_sync_enabled",
  "ai_enabled"
];
const MODEL_ID_RE = /^[a-zA-Z0-9._-]{3,64}$/;

export async function getAutomationState(db) {
  const { results } = await db.prepare("SELECT key,value FROM automation_state").all();
  const state = Object.fromEntries(results.map(row => [row.key, row.value]));
  const usage = await db.prepare(`SELECT date('now') AS day, count(*) AS used FROM automation_actions
    WHERE action_type='outreach_dry_run' AND created_at>=date('now') AND created_at<date('now','+1 day')`).first();
  return {
    ...state,
    daily_used: String(usage.used),
    daily_window: usage.day,
    live_email_send_enabled: "false",
    live_email_send_implemented: "false"
  };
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
  const status = state.mode === 'paused' ? 'paused' : Number(state.daily_used) >= Number(state.daily_cap) ? 'quota_exhausted' : 'ok';
  const now = new Date().toISOString();
  await env.DB.batch(['last_run_at', 'last_run_status'].map((key, i) => env.DB.prepare(
    'UPDATE automation_state SET value=?,updated_at=? WHERE key=?'
  ).bind(i ? `${status}:${processed} (${trigger})` : now, now, key)));
  return { status, processed, mode: state.mode, daily_cap: Number(state.daily_cap), daily_used: Number(state.daily_used) };
}

async function safeQuery(db, sql, fallback) {
  try {
    return await db.prepare(sql).all();
  } catch {
    return { results: fallback };
  }
}

async function safeFirst(db, sql, fallback) {
  try {
    return (await db.prepare(sql).first()) || fallback;
  } catch {
    return fallback;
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
    const { results: mailboxSync } = await safeQuery(
      env.DB,
      "SELECT mailbox_id, history_cursor, sync_status, last_sync_at, last_error, updated_at FROM mailbox_sync_state",
      []
    );
    const aiMonthly = await safeFirst(
      env.DB,
      `SELECT COUNT(*) AS calls, COALESCE(SUM(estimated_cost_usd), 0) AS cost_usd
       FROM ai_usage_logs
       WHERE strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')`,
      { calls: 0, cost_usd: 0 }
    );
    const { results: aiLogs } = await safeQuery(
      env.DB,
      "SELECT id, created_at, task_type, model_id, status, input_tokens, output_tokens, estimated_cost_usd, error_code FROM ai_usage_logs ORDER BY id DESC LIMIT 20",
      []
    );
    const latestDiscovery = await safeFirst(
      env.DB,
      "SELECT * FROM discovery_runs ORDER BY id DESC LIMIT 1",
      null
    );
    const enrichmentSummary = await safeFirst(
      env.DB,
      `SELECT
         SUM(CASE WHEN review_status = 'pending' THEN 1 ELSE 0 END) AS pending_reviews,
         COUNT(DISTINCT CASE WHEN created_at >= date('now') THEN lead_id END) AS checked_today
       FROM enrichment_results`,
      { pending_reviews: 0, checked_today: 0 }
    );
    const pendingDrafts = await safeFirst(
      env.DB,
      "SELECT COUNT(*) AS cnt FROM messages WHERE direction = 'outbound_draft' AND draft_status IN ('draft', 'needs_review')",
      { cnt: 0 }
    );
    const notificationAlerts = await safeFirst(
      env.DB,
      "SELECT COUNT(*) AS cnt FROM notifications WHERE status IN ('failed', 'ambiguous', 'held')",
      { cnt: 0 }
    );
    const { results: migrationReviews } = await safeQuery(
      env.DB,
      "SELECT kind, COUNT(*) AS cnt FROM migration_review WHERE resolution = '' GROUP BY kind",
      []
    );

    return json({
      state,
      notifications,
      actions,
      mailboxSync,
      aiUsage: {
        monthly: {
          calls: Number(aiMonthly.calls || 0),
          cost_usd: Number(aiMonthly.cost_usd || 0),
          budget_usd: Number(state.ai_monthly_budget_usd || 5)
        },
        logs: aiLogs
      },
      latestDiscovery,
      enrichmentSummary: {
        pending_reviews: Number(enrichmentSummary.pending_reviews || 0),
        checked_today: Number(enrichmentSummary.checked_today || 0)
      },
      operationalAlerts: {
        pending_drafts: Number(pendingDrafts.cnt || 0),
        pending_enrichments: Number(enrichmentSummary.pending_reviews || 0),
        failed_or_held_notifications: Number(notificationAlerts.cnt || 0),
        sync_errors: mailboxSync.filter(s => s.last_error || s.sync_status === "missing_credentials" || s.sync_status === "error"),
        migration_reviews: migrationReviews
      }
    });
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
    if (input.enrichment_daily_limit !== undefined) {
      const limit = Number(input.enrichment_daily_limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
        return json({ error: "enrichment_daily_limit must be integer 1..50" }, 400);
      }
      updates.push(["enrichment_daily_limit", String(limit)]);
    }
    if (input.ai_monthly_budget_usd !== undefined) {
      const budget = Number(input.ai_monthly_budget_usd);
      if (!Number.isFinite(budget) || budget < 0 || budget > 100) {
        return json({ error: "ai_monthly_budget_usd must be 0..100" }, 400);
      }
      updates.push(["ai_monthly_budget_usd", budget.toFixed(2)]);
    }
    if (input.ai_model_id !== undefined) {
      const modelId = String(input.ai_model_id || "").trim();
      if (!MODEL_ID_RE.test(modelId)) {
        return json({ error: "Invalid ai_model_id" }, 400);
      }
      updates.push(["ai_model_id", modelId]);
    }
    for (const flagKey of BOOLEAN_FLAG_KEYS) {
      if (input[flagKey] !== undefined) {
        if (typeof input[flagKey] !== "boolean") {
          return json({ error: `${flagKey} must be boolean` }, 400);
        }
        updates.push([flagKey, String(input[flagKey])]);
      }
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
    const result = await recordTestNotification(env.DB, eventType, label);
    return json(result);
  }

  return json({ error: "Not found" }, 404);
}
