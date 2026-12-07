import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { communicationsApi } from "../src/communications.js";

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
  return { sql, DB: { prepare } };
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
