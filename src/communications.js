import { json, readJson } from "./inquiries.js";

const ALLOWED_DRAFT_STATUSES = new Set(["draft", "needs_review", "approved_manual", "rejected"]);

export async function communicationsApi(request, env, pathname) {
  if (!env.DB) return json({ error: "D1 binding unavailable" }, 503);

  if (pathname === "/api/admin/messages" && request.method === "GET") {
    const url = new URL(request.url);
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") || 30)));
    const { results: messages } = await env.DB.prepare(
      `SELECT m.*, l.business_name AS lead_name
       FROM messages m
       LEFT JOIN leads l ON l.id = m.lead_id
       ORDER BY m.id DESC LIMIT ?`
    ).bind(limit).all();
    const { results: syncStates } = await env.DB.prepare(
      "SELECT mailbox_id, history_cursor, sync_status, last_sync_at, last_error FROM mailbox_sync_state"
    ).all();
    const aiSpend = await env.DB.prepare(
      `SELECT COUNT(*) AS calls, COALESCE(SUM(estimated_cost_usd), 0) AS monthly_cost_usd
       FROM ai_usage_logs
       WHERE strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')`
    ).first();
    return json({ messages, syncStates, aiSpend });
  }

  const msgMatch = pathname.match(/^\/api\/admin\/messages\/(\d+)$/);
  if (msgMatch && request.method === "PATCH") {
    const id = Number(msgMatch[1]);
    const input = await readJson(request);
    if (!input || !ALLOWED_DRAFT_STATUSES.has(input.draft_status)) {
      return json({ error: "Invalid draft_status" }, 400);
    }
    const now = new Date().toISOString();
    const res = await env.DB.prepare(
      "UPDATE messages SET draft_status = ?, updated_at = ? WHERE id = ? AND direction = 'outbound_draft'"
    ).bind(input.draft_status, now, id).run();
    if (!res.meta?.changes) return json({ error: "Draft message not found" }, 404);
    const updated = await env.DB.prepare("SELECT * FROM messages WHERE id = ?").bind(id).first();
    return json({ message: updated });
  }

  if (pathname === "/api/admin/discovery" && request.method === "GET") {
    const { results: runs } = await env.DB.prepare(
      "SELECT * FROM discovery_runs ORDER BY id DESC LIMIT 20"
    ).all();
    const { results: provenance } = await env.DB.prepare(
      `SELECT p.*, l.business_name, l.status AS lead_status, l.outreach_eligible
       FROM discovery_provenance p
       LEFT JOIN leads l ON l.id = p.lead_id
       ORDER BY p.id DESC LIMIT 30`
    ).all();
    return json({ runs, provenance });
  }

  return json({ error: "Not found" }, 404);
}
