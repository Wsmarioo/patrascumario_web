import { json, readJson } from "./inquiries.js";
import { canonicalizeContact } from "./crm.js";

const ALLOWED_DRAFT_STATUSES = new Set(["draft", "needs_review", "approved_manual", "rejected"]);
const ALLOWED_ENRICHMENT_STATUSES = new Set(["accepted", "dismissed"]);
const ALLOWED_WEBSITE_CONDITIONS = new Set(["none", "broken", "social_only", "poor_mobile", "adequate", "unknown"]);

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
    const { results: aiLogs } = await env.DB.prepare(
      "SELECT id, created_at, task_type, model_id, status, input_tokens, output_tokens, estimated_cost_usd, error_code FROM ai_usage_logs ORDER BY id DESC LIMIT 20"
    ).all();
    return json({ messages, syncStates, aiSpend, aiLogs });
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

  if (pathname === "/api/admin/enrichment" && request.method === "GET") {
    const url = new URL(request.url);
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") || 30)));
    const { results } = await env.DB.prepare(
      `SELECT e.*, l.business_name, l.city, l.country, l.version AS lead_version,
              l.contact_method AS current_contact_method, l.contact_value AS current_contact_value,
              l.status AS lead_status, l.outreach_eligible
       FROM enrichment_results e
       JOIN leads l ON l.id = e.lead_id
       ORDER BY CASE WHEN e.review_status = 'pending' THEN 0 ELSE 1 END, e.id DESC
       LIMIT ?`
    ).bind(limit).all();
    const summary = await env.DB.prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN review_status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN review_status = 'accepted' THEN 1 ELSE 0 END) AS accepted,
         SUM(CASE WHEN review_status = 'dismissed' THEN 1 ELSE 0 END) AS dismissed
       FROM enrichment_results`
    ).first();
    return json({ results, summary });
  }

  const enrichMatch = pathname.match(/^\/api\/admin\/enrichment\/(\d+)$/);
  if (enrichMatch && request.method === "PATCH") {
    const id = Number(enrichMatch[1]);
    const input = await readJson(request);
    if (!input || !ALLOWED_ENRICHMENT_STATUSES.has(input.review_status)) {
      return json({ error: "Invalid review_status (allowed: accepted, dismissed)" }, 400);
    }

    const row = await env.DB.prepare(
      `SELECT e.*, l.version AS lead_version, l.website_condition AS current_website_condition
       FROM enrichment_results e
       JOIN leads l ON l.id = e.lead_id
       WHERE e.id = ?`
    ).bind(id).first();
    if (!row) return json({ error: "Enrichment result not found" }, 404);

    const now = new Date().toISOString();
    if (input.review_status === "dismissed") {
      await env.DB.prepare(
        "UPDATE enrichment_results SET review_status = 'dismissed', updated_at = ? WHERE id = ?"
      ).bind(now, id).run();
      const updated = await env.DB.prepare("SELECT * FROM enrichment_results WHERE id = ?").bind(id).first();
      return json({ result: updated });
    }

    if (row.discovered_method && row.discovered_value) {
      const canonical = canonicalizeContact(row.discovered_method, row.discovered_value);
      if (!canonical) {
        return json({ error: "Discovered contact cannot be canonicalized" }, 400);
      }
      const suppressed = await env.DB.prepare(
        `SELECT 1 AS found FROM suppressions
         WHERE normalized_value = ?
           AND (channel = 'All' OR channel = ? OR (channel IN ('WhatsApp', 'Phone') AND ? IN ('WhatsApp', 'Phone')))
         LIMIT 1`
      ).bind(canonical, row.discovered_method, row.discovered_method).first();
      if (suppressed?.found) {
        await env.DB.prepare(
          "UPDATE enrichment_results SET review_status = 'dismissed', updated_at = ? WHERE id = ?"
        ).bind(now, id).run();
        return json({ error: "Discovered contact is suppressed" }, 409);
      }

      const nextCondition = ALLOWED_WEBSITE_CONDITIONS.has(row.website_condition)
        ? row.website_condition
        : row.current_website_condition;

      // Updating contact details clears outreach_eligible and approval evidence per CORE_INVARIANTS.
      const leadRes = await env.DB.prepare(
        `UPDATE leads
         SET contact_method = ?, contact_value = ?, website_condition = ?,
             outreach_eligible = 0, eligibility_basis = 'pending_review',
             verified_at = '', approval_evidence = '',
             version = version + 1, updated_at = ?
         WHERE id = ? AND version = ?`
      ).bind(row.discovered_method, canonical, nextCondition, now, row.lead_id, row.lead_version).run();
      if (!leadRes.meta?.changes) {
        return json({ error: "Lead was modified concurrently; reload and retry" }, 409);
      }
    } else if (row.website_condition === "broken") {
      const leadRes = await env.DB.prepare(
        `UPDATE leads
         SET website_condition = 'broken', version = version + 1, updated_at = ?
         WHERE id = ? AND version = ?`
      ).bind(now, row.lead_id, row.lead_version).run();
      if (!leadRes.meta?.changes) {
        return json({ error: "Lead was modified concurrently; reload and retry" }, 409);
      }
    }

    await env.DB.prepare(
      "UPDATE enrichment_results SET review_status = 'accepted', updated_at = ? WHERE id = ?"
    ).bind(now, id).run();
    const updated = await env.DB.prepare("SELECT * FROM enrichment_results WHERE id = ?").bind(id).first();
    return json({ result: updated });
  }

  return json({ error: "Not found" }, 404);
}
