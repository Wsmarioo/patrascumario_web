import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { communicationsApi } from "../src/communications.js";
import { automationApi } from "../src/automation.js";

const migrations = readdirSync("migrations").sort().map(file => readFileSync("migrations/" + file, "utf8"));

function fixture() {
  const sql = new DatabaseSync(":memory:");
  for (const migration of migrations) sql.exec(migration);
  function prepare(query, args = []) {
    const statement = sql.prepare(query);
    function run() {
      const result = statement.run(...args);
      return { meta: { changes: result.changes, last_row_id: result.lastInsertRowid } };
    }
    return {
      bind: (...values) => prepare(query, values),
      run,
      first: () => statement.get(...args),
      all: () => ({ results: statement.all(...args) })
    };
  }
  return {
    sql,
    DB: {
      prepare,
      batch: stmts => stmts.map(s => s.run())
    }
  };
}

test("communicationsApi reads messages, discovery provenance, and updates draft_status only", async () => {
  const { sql, DB } = fixture();
  const now = "2026-12-07T12:00:00.000Z";
  sql.prepare(
    `INSERT INTO messages (created_at, updated_at, provider, direction, sender, recipient, subject, body_excerpt, draft_status)
     VALUES (?, ?, 'simulated', 'outbound_draft', 'studio@local.test', 'lead@example.com', 'Hello', 'Quick question', 'draft')`
  ).run(now, now);

  const listRes = await communicationsApi(new Request("http://localhost/api/admin/messages"), { DB }, "/api/admin/messages");
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.equal(listData.messages.length, 1);

  const patchRes = await communicationsApi(
    new Request("http://localhost/api/admin/messages/1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ draft_status: "approved_manual" })
    }),
    { DB },
    "/api/admin/messages/1"
  );
  assert.equal(patchRes.status, 200);
  const patchData = await patchRes.json();
  assert.equal(patchData.message.draft_status, "approved_manual");

  const discRes = await communicationsApi(new Request("http://localhost/api/admin/discovery"), { DB }, "/api/admin/discovery");
  assert.equal(discRes.status, 200);
  const discData = await discRes.json();
  assert.deepEqual(discData.runs, []);
});

test("enrichment review API accepts discovered contact without granting eligibility and blocks suppressed contacts", async () => {
  const { sql, DB } = fixture();
  const now = "2026-12-07T12:00:00.000Z";
  sql.prepare(
    `INSERT INTO leads (created_at, updated_at, business_name, normalized_key, city, country, niche, website_url, website_condition, contact_method, contact_value, status, outreach_eligible, eligibility_basis, verified_at, approval_evidence, version)
     VALUES (?, ?, 'Stillwell Barbers', 'stillwell barbers|london|gb', 'London', 'GB', 'barber', 'https://stillwell.test', 'adequate', 'Phone', '447700900111', 'Qualified', 1, 'b2b_verified', ?, 'Owner checked', 1)`
  ).run(now, now, now);

  sql.prepare(
    `INSERT INTO enrichment_results (created_at, updated_at, lead_id, website_url, final_url, website_condition, http_status, discovered_method, discovered_value, reason, review_status)
     VALUES (?, ?, 1, 'https://stillwell.test', 'https://stillwell.test', 'adequate', 200, 'Email', 'hello@stillwell.test', 'verified_ok', 'pending')`
  ).run(now, now);

  const listRes = await communicationsApi(new Request("http://localhost/api/admin/enrichment"), { DB }, "/api/admin/enrichment");
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.equal(listData.results.length, 1);
  assert.equal(listData.summary.pending, 1);

  const acceptRes = await communicationsApi(
    new Request("http://localhost/api/admin/enrichment/1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ review_status: "accepted" })
    }),
    { DB },
    "/api/admin/enrichment/1"
  );
  assert.equal(acceptRes.status, 200);

  const updatedLead = sql.prepare("SELECT contact_method, contact_value, outreach_eligible, eligibility_basis, approval_evidence, version FROM leads WHERE id = 1").get();
  assert.equal(updatedLead.contact_method, "Email");
  assert.equal(updatedLead.contact_value, "hello@stillwell.test");
  assert.equal(updatedLead.outreach_eligible, 0);
  assert.equal(updatedLead.eligibility_basis, "pending_review");
  assert.equal(updatedLead.approval_evidence, "");
  assert.equal(updatedLead.version, 2);

  sql.prepare("INSERT INTO suppressions (created_at, channel, normalized_value, reason) VALUES (?, 'Email', 'blocked@stillwell.test', 'opt_out')").run(now);
  sql.prepare(
    `INSERT INTO enrichment_results (created_at, updated_at, lead_id, website_url, final_url, website_condition, http_status, discovered_method, discovered_value, reason, review_status)
     VALUES (?, ?, 1, 'https://stillwell.test', 'https://stillwell.test', 'adequate', 200, 'Email', 'blocked@stillwell.test', 'verified_ok', 'pending')`
  ).run(now, now);

  const blockedRes = await communicationsApi(
    new Request("http://localhost/api/admin/enrichment/2", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ review_status: "accepted" })
    }),
    { DB },
    "/api/admin/enrichment/2"
  );
  assert.equal(blockedRes.status, 409);
});

test("automationApi toggles independent module flags and reports operational alerts", async () => {
  const { DB } = fixture();
  const patchRes = await automationApi(
    new Request("http://localhost/api/admin/automation", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        discovery_enabled: true,
        enrichment_enabled: true,
        gmail_sync_enabled: false,
        ai_enabled: true,
        owner_notifications_enabled: true,
        enrichment_daily_limit: 15,
        ai_model_id: "gemini-2.5-flash",
        ai_monthly_budget_usd: 7.5
      })
    }),
    { DB },
    "/api/admin/automation"
  );
  assert.equal(patchRes.status, 200);
  const patchData = await patchRes.json();
  assert.equal(patchData.state.discovery_enabled, "true");
  assert.equal(patchData.state.enrichment_enabled, "true");
  assert.equal(patchData.state.gmail_sync_enabled, "false");
  assert.equal(patchData.state.ai_enabled, "true");
  assert.equal(patchData.state.owner_notifications_enabled, "true");
  assert.equal(patchData.state.live_email_send_implemented, "false");

  const getRes = await automationApi(new Request("http://localhost/api/admin/automation"), { DB }, "/api/admin/automation");
  assert.equal(getRes.status, 200);
  const getData = await getRes.json();
  assert.equal(getData.aiUsage.monthly.budget_usd, 7.5);
  assert.ok("operationalAlerts" in getData);
  assert.ok("enrichmentSummary" in getData);
});
