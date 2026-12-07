import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import worker from "../src/worker.js";
import { regions, resolveRegion } from "../src/regions.js";
import { validateInquiry } from "../src/inquiries.js";
import { canAccessAdmin, hasSameOrigin } from "../src/access.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scoreLead, isExcludedCity, parseCsv, validateLeadInput, canonicalizeContact } from "../src/crm.js";
import {
  buildNotificationSummary,
  isApprovedWebhookUrl,
  notifyEvent,
  retryPendingAndFailedNotifications,
  sanitizeError
} from "../src/notifications.js";
import { runAutomationBatch } from "../src/automation.js";

const template = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const fixture = { business: "Studio test inquiry", link: "https://maps.google.com/?q=test",
  contact_method: "Email", contact_value: "tester@example.com", notes: "Local test", region: "UK" };
const studio = process.env.STUDIO_TEST_URL;
if (studio && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(studio).hostname)) {
  throw new Error("STUDIO_TEST_URL must point to a local Worker");
}

test("country mapping and cookie precedence", () => {
  for (const [country, region] of [["RO","RO"],["GB","UK"],["DE","EU"],["US","US"],["CH","EU"],["CA","US"]]) {
    const request = Object.assign(new Request("https://studio.test"), { cf: { country } });
    assert.deepEqual(resolveRegion(request), { region, confirmed: false });
  }
  assert.deepEqual(resolveRegion(new Request("https://studio.test", {
    headers: { cookie: "pm_region=UK; pm_region_confirmed=1" }
  })), { region: "UK", confirmed: true });
  assert.equal(resolveRegion(new Request("https://studio.test", { headers: { cookie: "pm_region=__proto__" } })).region, "US");
});

test("region dictionaries cover every page key and match", () => {
  const keys = Object.keys(regions.US.copy).sort();
  for (const config of Object.values(regions)) {
    assert.deepEqual(Object.keys(config.copy).sort(), keys);
    for (const text of Object.values(config.copy)) assert.ok(text && !/[{}\[\]]/.test(text));
    for (const match of template.matchAll(/data-text="([^"]+)"/g)) assert.ok(config.copy[match[1]], match[1]);
  }
});

test("inquiry checks reject honeypots and unsafe links, and normalize a phone", async () => {
  assert.ok(validateInquiry(fixture));
  assert.equal(validateInquiry({ ...fixture, link: "javascript:alert(1)" }), null);
  assert.equal(validateInquiry({ ...fixture, website_hp: "spam" }), null);
  assert.equal(validateInquiry({ ...fixture, contact_method: "WhatsApp", contact_value: "+40 723 456 789" }).contact, "40723456789");
  const spam = new Request("https://studio.test/api/inquiries", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...fixture, website_hp: "spam" })
  });
  assert.equal((await worker.fetch(spam, {}, {})).status, 400);
});

test("admin rejects a forged identity header even with the allowlisted email", async () => {
  const request = new Request("https://studio.test/admin", {
    headers: { "Cf-Access-Authenticated-User-Email": "admin@example.com" }
  });
  assert.equal(await canAccessAdmin(request, { REQUIRE_CF_ACCESS: "true", ADMIN_EMAIL: "admin@example.com",
    CF_ACCESS_ISSUER: "https://test.cloudflareaccess.com", CF_ACCESS_AUD: "test" }), false);
  assert.equal((await worker.fetch(request, {}, {})).status, 403);
});

test("admin verifies signed Access tokens from the assertion header or authorization cookie", async t => {
  const issuer = "https://test.cloudflareaccess.com";
  const email = "admin@example.com";
  const now = Math.floor(Date.now() / 1000);
  const env = { CF_ACCESS_ISSUER: issuer + "/", CF_ACCESS_AUD: "studio", ADMIN_EMAIL: " ADMIN@example.com " };
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key" };
  const certs = t.mock.method(globalThis, "fetch", async () => Response.json({ keys: [jwk] }));
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  function token(overrides = {}) {
    const header = encode({ alg: "RS256", kid: jwk.kid });
    const payload = encode({ iss: issuer, aud: ["studio"], exp: now + 60, email, ...overrides });
    const message = header + "." + payload;
    return message + "." + sign("sha256", Buffer.from(message), privateKey).toString("base64url");
  }
  const verify = headers => canAccessAdmin(new Request("https://studio.workers.dev/admin", { headers }), env);
  const cookie = jwt => ({ Cookie: "pm_region=RO; CF_Authorization=" + jwt + "; other=1" });
  const valid = token();
  assert.equal(await verify({ "Cf-Access-Jwt-Assertion": valid, "Cf-Access-Authenticated-User-Email": email }), true);
  assert.equal(await verify(cookie(valid)), true);
  assert.ok(certs.mock.calls.every(call => call.arguments[0] === issuer + "/cdn-cgi/access/certs"));
  assert.equal(await verify({ ...cookie(valid), "Cf-Access-Jwt-Assertion": "invalid" }), false);
  assert.equal(await verify({ ...cookie(valid), "Cf-Access-Authenticated-User-Email": "other@example.com" }), false);
  assert.equal(await verify({ Cookie: "Other_CF_Authorization=" + valid }), false);
  for (const claims of [
    { aud: ["other"] }, { exp: now - 1 }, { email: "other@example.com" },
    { email: null }, { nbf: now + 60 }, { iss: issuer + "/other" }
  ]) {
    assert.equal(await verify(cookie(token(claims))), false, JSON.stringify(claims));
  }
  assert.equal(await verify(cookie(valid.slice(0, valid.lastIndexOf(".") + 1) + "AAAA")), false);
  assert.equal(await canAccessAdmin(new Request("https://studio.workers.dev/admin", { headers: cookie(valid) }), {
    CF_ACCESS_ISSUER: issuer, CF_ACCESS_AUD: "studio"
  }), false);
  assert.equal(await verify(cookie(token({ nbf: "invalid" }))), false);
});

test("CSRF protection blocks cross-origin and cookie-only mutations", async () => {
  const localEnv = { LOCAL_DEV: "true", REQUIRE_CF_ACCESS: "false" };
  assert.equal(hasSameOrigin(new Request("http://127.0.0.1/api/admin/inquiries/1", {
    method: "PATCH", headers: { Cookie: "CF_Authorization=abc", Origin: "https://evil.example" }
  })), false);
  assert.equal(hasSameOrigin(new Request("http://127.0.0.1/api/admin/inquiries/1", {
    method: "DELETE", headers: { Cookie: "CF_Authorization=abc", "Sec-Fetch-Site": "cross-site", Origin: "http://127.0.0.1" }
  })), false);
  assert.equal(hasSameOrigin(new Request("http://127.0.0.1/api/admin/inquiries/1", {
    method: "PATCH", headers: { Cookie: "CF_Authorization=abc" }
  })), false);
  assert.equal(hasSameOrigin(new Request("http://127.0.0.1/api/admin/inquiries/1", {
    method: "PATCH", headers: { Cookie: "CF_Authorization=abc", Origin: "http://127.0.0.1", "Sec-Fetch-Site": "same-origin" }
  })), true);

  const csrfRes = await worker.fetch(new Request("http://127.0.0.1/api/admin/inquiries/1", {
    method: "PATCH",
    headers: { "content-type": "application/json", Cookie: "CF_Authorization=abc", Origin: "https://evil.example" },
    body: JSON.stringify({ status: "Won", admin_notes: "" })
  }), localEnv, {});
  assert.equal(csrfRes.status, 403);
});

test("malformed percent-encoded paths return 400 instead of 503", async () => {
  const res = await worker.fetch(new Request("https://studio.test/%E0%A4%A"), {}, {});
  assert.equal(res.status, 400);
});

test("inquiry submission enforces rate limits per client IP", async () => {
  const counts = new Map();
  const mockDb = {
    async batch(stmts) {
      return Promise.all(stmts.map(s => s.run()));
    },
    prepare(sql) {
      const exec = (args = []) => ({
        async first() {
          if (sql.includes("INSERT INTO rate_limits")) {
            const [key, expiresAt, nowSec] = args;
            const prev = counts.get(key);
            const next = !prev || prev.expires_at <= nowSec
              ? { count: 1, expires_at: expiresAt }
              : { count: prev.count + 1, expires_at: prev.expires_at };
            counts.set(key, next);
            return next;
          }
          return null;
        },
        async run() {
          return { meta: { changes: 1 } };
        }
      });
      return { ...exec(), bind: (...args) => exec(args) };
    }
  };
  const env = { DB: mockDb, INQUIRY_RATE_LIMIT: "2" };
  const makeReq = () => new Request("https://studio.test/api/inquiries", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
    body: JSON.stringify(fixture)
  });
  assert.equal((await worker.fetch(makeReq(), env, {})).status, 201);
  assert.equal((await worker.fetch(makeReq(), env, {})).status, 201);
  const blocked = await worker.fetch(makeReq(), env, {});
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
});

test("source files are valid UTF-8 without a BOM", () => {
  const root = new URL("../", import.meta.url);
  for (const dir of ["", "public", "public/_admin", "src", "tests", "migrations"]) {
    for (const item of readdirSync(new URL(dir ? dir + "/" : "", root), { withFileTypes: true })) {
      if (!item.isFile() || !/\.(?:html|css|m?js|jsonc|md|sql|gitignore|assetsignore)$/.test(item.name)) continue;
      const content = readFileSync(new URL((dir ? dir + "/" : "") + item.name, root));
      assert.notDeepEqual(content.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]), item.name);
      new TextDecoder("utf-8", { fatal: true }).decode(content);
    }
  }
});

test("native HTMLRewriter personalizes the initial markup and sets both cookies", { skip: !studio }, async () => {
  for (const [id, config] of Object.entries(regions)) {
    const response = await fetch(studio + "/index.html", { headers: { cookie: "pm_region=" + id + "; pm_region_confirmed=1" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const html = await response.text();
    for (const snippet of ['lang="' + config.lang + '"', config.copy.title, config.copy.price, config.copy.monthly,
      config.image, config.demo, 'name="pm-region" content="' + id + '"', 'name="pm-region-confirmed" content="true"',
      'value="' + config.method + '" selected', config.copy.bookingB]) assert.ok(html.includes(snippet), snippet);
  }
  const response = await fetch(studio + "/api/region", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ region: "RO" })
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.getSetCookie().join(" "), /pm_region=RO;.*Secure.*pm_region_confirmed=1/);
});

test("D1 create, list, patch and delete round trip", { skip: !studio }, async () => {
  const endpoint = studio + "/api/admin/inquiries";
  const request = (url, method, data) => fetch(url, {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(data)
  });
  assert.equal((await request(studio + "/api/inquiries", "POST", fixture)).status, 201);
  const { inquiries } = await (await fetch(endpoint)).json();
  const lead = inquiries.find(item => item.business_name === fixture.business);
  assert.ok(lead);
  assert.equal(lead.region, "UK");
  assert.equal(lead.status, "New");
  try {
    assert.equal((await request(endpoint + "/" + lead.id, "PATCH", { status: "Won", admin_notes: "Verified" })).status, 200);
    const updated = (await (await fetch(endpoint)).json()).inquiries.find(item => item.id === lead.id);
    assert.equal(updated.status, "Won");
    assert.equal(updated.admin_notes, "Verified");
  } finally {
    assert.equal((await request(endpoint + "/" + lead.id, "DELETE")).status, 200);
  }
});

test("CRM scoring, Ploiești exclusion, and CSV parsing", () => {
  assert.equal(isExcludedCity("Ploiești"), true);
  assert.equal(isExcludedCity("ploiesti"), true);
  assert.equal(isExcludedCity("București"), false);

  const high = scoreLead({ websiteCondition: "none", rating: 4.7, reviewsCount: 42, contactValue: "a@b.com", niche: "barber" });
  assert.equal(high.score, 75);
  assert.deepEqual(high.reasons, ["NO_WEBSITE", "ESTABLISHED_BUSINESS", "VERIFIED_CONTACT", "PRIORITY_NICHE"]);

  const parsed = parseCsv('business_name,city,notes\n"Alpha, Barber",London,"Line 1\n""Line 2"""\n');
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].business_name, "Alpha, Barber");
  assert.equal(parsed.rows[0].notes, 'Line 1\n"Line 2"');
  assert.ok(parseCsv('business_name,city\n"Unclosed,London').error);

  assert.equal(canonicalizeContact("Email", "USER@Example.COM"), "user@example.com");
  assert.equal(canonicalizeContact("WhatsApp", "+40 723 456 789"), "40723456789");
  assert.equal(
    canonicalizeContact("Facebook", "https://www.facebook.com/stillwellbarbers/?fbclid=123"),
    "https://facebook.com/stillwellbarbers"
  );

  assert.ok(validateLeadInput({ business_name: "Test", contact_method: "Email", contact_value: "USER@Example.COM" }).data.contact_value === "user@example.com");
  assert.ok(validateLeadInput({ business_name: "Test", website_url: "javascript:alert(1)" }).error);
  assert.ok(validateLeadInput({ business_name: "Test", outreach_eligible: "true" }).error);
});

test("CRM leads, legacy Windows CSV schemas, concurrent edits, and suppression", { skip: !studio }, async () => {
  const req = (path, method, data) => fetch(studio + path, {
    method,
    headers: data ? { "content-type": "application/json" } : undefined,
    body: data ? JSON.stringify(data) : undefined
  });

  const createdIds = [];
  try {
    // 1. Create lead defaults to outreach_eligible = 0 (pending_review)
    const createRes = await req("/api/admin/leads", "POST", {
      business_name: "Stillwell Synthetic Barbers",
      city: "London",
      country: "UK",
      niche: "barber",
      website_condition: "none",
      contact_method: "Email",
      contact_value: "stillwell@example.com"
    });
    assert.equal(createRes.status, 201);
    const { lead } = await createRes.json();
    createdIds.push(lead.id);
    assert.equal(lead.outreach_eligible, 0);
    assert.equal(lead.eligibility_basis, "pending_review");

    // H6: Cannot enable outreach_eligible without verified basis
    const badElig = await req(`/api/admin/leads/${lead.id}`, "PATCH", { outreach_eligible: true });
    assert.equal(badElig.status, 400);

    // M1: Optimistic concurrency control with version
    const okPatch = await req(`/api/admin/leads/${lead.id}`, "PATCH", {
      version: lead.version,
      outreach_eligible: true,
      eligibility_basis: "b2b_verified"
    });
    assert.equal(okPatch.status, 200);
    const stalePatch = await req(`/api/admin/leads/${lead.id}`, "PATCH", {
      version: lead.version,
      notes: "stale overwrite"
    });
    assert.equal(stalePatch.status, 409);

    // 2. Legacy Windows leads_tracker.csv + qualified_leads.csv import & dedupe
    const trackerCsv = [
      "lead_id,date_added,market,niche,business_name,city,maps_url,current_web_status,channel,contact_handle,status,demo_url,quote_amount,notes",
      'TRK-001,2026-11-15,UK,auto_moto,"Rivet\nGarage",Manchester,https://maps.google.com/?q=rivet,broken_site,email,rivet@example.com,In Discussion,https://web-studio-demos.bypatrascumario.workers.dev/auto_moto_v1/,600,"Multiline\nnote"',
      "TRK-002,2026-11-16,RO,barber,Ploiesti Excluded Shop,Ploiești,https://maps.google.com/?q=p,no_website,whatsapp,+40 722 000 111,New,,500,",
      "TRK-001,2026-11-15,UK,auto_moto,Rivet Duplicate,Manchester,https://maps.google.com/?q=rivet,broken_site,email,rivet@example.com,New,,,"
    ].join("\n");

    const preview = await (await req("/api/admin/leads/import", "POST", { csv: trackerCsv, dryRun: true })).json();
    assert.equal(preview.preview, true);
    assert.equal(preview.valid, 2);
    assert.equal(preview.duplicates, 1);
    assert.equal(preview.rows.length, 3);

    // Concurrent import of same CSV: only 2 inserted total, zero crashes or duplicates
    const [imp1, imp2] = await Promise.all([
      req("/api/admin/leads/import", "POST", { csv: trackerCsv, dryRun: false }).then(r => r.json()),
      req("/api/admin/leads/import", "POST", { csv: trackerCsv, dryRun: false }).then(r => r.json())
    ]);
    assert.equal(imp1.inserted + imp2.inserted, 2);

    const { leads, counts } = await (await req("/api/admin/leads?limit=50&offset=0", "GET")).json();
    assert.ok(counts.total >= 3);
    const rivet = leads.find(l => l.source_lead_id === "TRK-001");
    const ploiesti = leads.find(l => l.source_lead_id === "TRK-002");
    assert.ok(rivet && ploiesti);
    createdIds.push(rivet.id, ploiesti.id);
    assert.equal(rivet.status, "In Discussion");
    assert.equal(rivet.source_date_added, "2026-11-15");
    assert.equal(rivet.quote_amount, "600");
    assert.equal(rivet.country, "GB");
    assert.equal(rivet.outreach_eligible, 0);
    assert.equal(ploiesti.status, "Rejected");

    // 3. Suppression canonicalization (Phone/WhatsApp equivalence)
    const suppRes = await req("/api/admin/suppressions", "POST", {
      channel: "Phone", value: "+40 722 000 111", reason: "opt_out"
    });
    assert.equal(suppRes.status, 201);
    const { leads: afterSupp } = await (await req("/api/admin/leads?status=Opted+Out", "GET")).json();
    assert.ok(afterSupp.some(l => l.id === ploiesti.id && l.outreach_eligible === 0));

    const { suppressions } = await (await req("/api/admin/suppressions", "GET")).json();
    const suppRow = suppressions.find(s => s.normalized_value === "40722000111");
    if (suppRow) await req(`/api/admin/suppressions/${suppRow.id}`, "DELETE");
  } finally {
    for (const id of createdIds) {
      await req(`/api/admin/leads/${id}`, "DELETE");
    }
  }
});

test("notification outbox reserves attempts atomically, handles ambiguous errors, and recovers crashed leases", async t => {
  const rows = [];
  const state = new Map([["owner_notifications_enabled", "true"]]);
  const mockDb = {
    prepare(sql) {
      const exec = (args = []) => ({
        async first() {
          if (sql.includes("FROM automation_state WHERE key = 'owner_notifications_enabled'")) {
            return { value: state.get("owner_notifications_enabled") };
          }
          if (sql.includes("FROM notifications WHERE dedupe_key = ?")) {
            return rows.find(r => r.dedupe_key === args[0]) || null;
          }
          return null;
        },
        async run() {
          if (sql.includes("INSERT OR IGNORE INTO notifications")) {
            const [, , dedupeKey, eventType, summary] = args;
            if (rows.some(r => r.dedupe_key === dedupeKey)) return { meta: { changes: 0 } };
            rows.push({
              id: rows.length + 1, dedupe_key: dedupeKey, event_type: eventType,
              summary, channel: "pending", status: "pending", attempts: 0,
              lease_token: "", lease_expires_at: "", last_error: ""
            });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("SET status = 'sending', lease_token = ?")) {
            const [leaseToken, leaseExpires, , dedupeKey, nowIso] = args;
            const row = rows.find(r =>
              r.dedupe_key === dedupeKey &&
              ["pending", "failed", "sending"].includes(r.status) &&
              r.attempts < 3 &&
              (!r.lease_expires_at || r.lease_expires_at <= nowIso)
            );
            if (!row) return { meta: { changes: 0 } };
            Object.assign(row, { status: "sending", lease_token: leaseToken, lease_expires_at: leaseExpires, attempts: row.attempts + 1 });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("SET channel = ?, status = ?, lease_token = ''")) {
            const [channel, status, , dedupeKey, leaseToken] = args;
            const row = rows.find(r => r.dedupe_key === dedupeKey && r.lease_token === leaseToken);
            if (!row) return { meta: { changes: 0 } };
            Object.assign(row, { channel, status, lease_token: "", lease_expires_at: "", last_error: "" });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("SET status = ?, lease_token = ''")) {
            const [status, err, , dedupeKey, leaseToken] = args;
            const row = rows.find(r => r.dedupe_key === dedupeKey && r.lease_token === leaseToken);
            if (!row) return { meta: { changes: 0 } };
            Object.assign(row, { status, lease_token: "", lease_expires_at: "", last_error: err });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("SET status = 'ambiguous', lease_token = ''")) {
            const [, nowIso] = args;
            let changes = 0;
            for (const r of rows) {
              if (r.status === "sending" && r.lease_expires_at && r.lease_expires_at <= nowIso) {
                Object.assign(r, { status: "ambiguous", lease_token: "", lease_expires_at: "" });
                changes++;
              }
            }
            return { meta: { changes } };
          }
          return { meta: { changes: 0 } };
        },
        async all() {
          return { results: rows.filter(r => ["pending", "failed"].includes(r.status) && r.attempts < 3) };
        }
      });
      return { ...exec(), bind: (...args) => exec(args) };
    }
  };

  assert.equal(isApprovedWebhookUrl("https://evil.example/hook"), false);
  assert.equal(isApprovedWebhookUrl("https://discord.com/api/webhooks/1/2"), true);
  assert.equal(sanitizeError(new Error("https://discord.com/api/webhooks/secret?token=abc")), "[url]");

  let callCount = 0;
  t.mock.method(globalThis, "fetch", async (_url, opts) => {
    assert.equal(opts.redirect, "error");
    callCount++;
    if (callCount === 1) return new Response("bad gateway", { status: 502 });
    if (callCount === 2) throw new Error("network timeout");
    return new Response("ok", { status: 200 });
  });

  const env = {
    DB: mockDb,
    NOTIFY_WEBHOOK_URL: "https://discord.com/api/webhooks/synthetic/test",
    ALLOWED_WEBHOOK_HOSTS: "discord.com"
  };
  assert.ok(!buildNotificationSummary("inquiry_created", "Acme").includes("secret@"));

  // 1. Definite 502 failure -> 'failed', retried -> ambiguous timeout -> 'ambiguous' (no blind retry)
  const first = await notifyEvent(env, { dedupeKey: "inq:1", eventType: "inquiry_created", label: "Acme" });
  assert.equal(first.status, "failed");
  const dup = await notifyEvent(env, { dedupeKey: "inq:1", eventType: "inquiry_created", label: "Acme" });
  assert.equal(dup.status, "deduplicated");

  const retry1 = await retryPendingAndFailedNotifications(env, { limit: 5 });
  assert.equal(retry1.retried, 1);
  assert.equal(rows[0].status, "ambiguous");

  // 2. Crash recovery marks expired 'sending' lease as 'ambiguous' without resending
  rows.push({
    id: 2, dedupe_key: "inq:crashed", event_type: "inquiry_created",
    summary: "Crashed", channel: "pending", status: "sending", attempts: 1,
    lease_token: "old", lease_expires_at: "2020-01-01T00:00:00.000Z", last_error: ""
  });
  await retryPendingAndFailedNotifications(env, { limit: 5 });
  assert.equal(rows[1].status, "ambiguous");
  assert.equal(callCount, 2);
});

test("automation dry-run batch enforces lock, quota exhaustion, UTC rollover, and settings validation", { skip: !studio }, async () => {
  const req = (path, method, data) => fetch(studio + path, {
    method,
    headers: data ? { "content-type": "application/json" } : undefined,
    body: data ? JSON.stringify(data) : undefined
  });

  const leadRes = await req("/api/admin/leads", "POST", {
    business_name: "Automation DryRun Barber",
    city: "London",
    country: "UK",
    niche: "barber",
    website_condition: "none",
    contact_method: "Email",
    contact_value: "dryrun-barber@example.com",
    status: "Qualified",
    outreach_eligible: true,
    eligibility_basis: "b2b_verified"
  });
  assert.equal(leadRes.status, 201);
  const { lead } = await leadRes.json();

  const lead2Res = await req("/api/admin/leads", "POST", {
    business_name: "Automation DryRun Barber 2",
    city: "Manchester",
    country: "UK",
    niche: "barber",
    website_condition: "none",
    contact_method: "Email",
    contact_value: "dryrun-barber-2@example.com",
    status: "Qualified",
    outreach_eligible: true,
    eligibility_basis: "b2b_verified"
  });
  assert.equal(lead2Res.status, 201);
  const { lead: lead2 } = await lead2Res.json();

  try {
    // M2 & M3: Reject invalid mode ('supervised') and partial invalid settings atomically
    const badSettings = await req("/api/admin/automation", "PATCH", { mode: "supervised", daily_cap: 5 });
    assert.equal(badSettings.status, 400);
    const badAtomic = await req("/api/admin/automation", "PATCH", { mode: "paused", daily_cap: 999 });
    assert.equal(badAtomic.status, 400);
    const initial = await (await req("/api/admin/automation", "GET")).json();
    assert.equal(initial.state.mode, "dry_run");

    // Set daily_cap = 1 to test quota exhaustion + concurrent run lock
    await req("/api/admin/automation", "PATCH", { daily_cap: 1 });
    const [r1, r2] = await Promise.all([
      req("/api/admin/automation/run", "POST").then(r => r.json()),
      req("/api/admin/automation/run", "POST").then(r => r.json())
    ]);
    assert.equal(r1.processed + r2.processed, 1);

    // Pausing outreach does not block test notifications when owner_notifications_enabled is true
    await req("/api/admin/automation", "PATCH", { mode: "paused", owner_notifications_enabled: true });
    const pausedRun = await (await req("/api/admin/automation/run", "POST")).json();
    assert.equal(pausedRun.status, "paused");

    const notifyRes = await (await req("/api/admin/notifications/test", "POST", {
      event_type: "reply_received", label: "Automation DryRun Barber"
    })).json();
    assert.equal(notifyRes.status, "dry_run");
  } finally {
    await req("/api/admin/automation", "PATCH", { mode: "dry_run", daily_cap: 10, owner_notifications_enabled: true });
    await req(`/api/admin/leads/${lead.id}`, "DELETE");
    await req(`/api/admin/leads/${lead2.id}`, "DELETE");
  }
});

test("database migration 0005 applies cleanly over populated 0001-0004 tables", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-mig-"));
  const persistDir = path.join(tmpDir, "state");
  const xdgDir = path.join(tmpDir, "xdg");
  const migDir = path.join(tmpDir, "migrations");
  fs.mkdirSync(xdgDir, { recursive: true });
  fs.mkdirSync(migDir, { recursive: true });

  const env = { ...process.env, XDG_CONFIG_HOME: xdgDir, CI: "true" };
  const wranglerBin = path.resolve("node_modules/.bin/wrangler");
  const srcMigDir = path.resolve("migrations");

  try {
    for (const f of ["0001_init.sql", "0002_rate_limits.sql", "0003_crm.sql", "0004_automation.sql"]) {
      fs.copyFileSync(path.join(srcMigDir, f), path.join(migDir, f));
    }
    const baseCfg = JSON.parse(fs.readFileSync(path.resolve("wrangler.jsonc"), "utf8"));
    baseCfg.d1_databases[0].migrations_dir = migDir;
    const tmpCfg = path.join(tmpDir, "wrangler.json");
    fs.writeFileSync(tmpCfg, JSON.stringify(baseCfg));

    execFileSync(wranglerBin, ["d1", "migrations", "apply", "DB", "--local", "--config", tmpCfg, "--persist-to", persistDir], {
      env, input: "y\n", stdio: "pipe"
    });
    execFileSync(wranglerBin, [
      "d1", "execute", "DB", "--local", "--config", tmpCfg, "--persist-to", persistDir,
      "--command", "INSERT INTO leads (created_at, updated_at, business_name, normalized_key) VALUES ('2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 'Populated Shop', 'populated shop|london|gb'); INSERT INTO inquiries (created_at, region, business_name, listing_url, contact_method, contact_value) VALUES ('2026-12-01T00:00:00Z', 'UK', 'Populated Inq', 'https://example.com', 'Email', 'a@b.com');"
    ], { env, stdio: "pipe" });

    fs.copyFileSync(path.join(srcMigDir, "0005_remediation.sql"), path.join(migDir, "0005_remediation.sql"));
    execFileSync(wranglerBin, ["d1", "migrations", "apply", "DB", "--local", "--config", tmpCfg, "--persist-to", persistDir], {
      env, input: "y\n", stdio: "pipe"
    });
    const out = execFileSync(wranglerBin, [
      "d1", "execute", "DB", "--local", "--config", tmpCfg, "--persist-to", persistDir, "--json",
      "--command", "SELECT business_name, version FROM leads; SELECT business_name FROM inquiries;"
    ], { env, encoding: "utf8" });
    assert.ok(out.includes("Populated Shop"));
    assert.ok(out.includes("Populated Inq"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("browser dashboard and public site smoke test", { skip: !studio }, async () => {
  const [homeRes, adminRes, dashJsRes, scriptJsRes] = await Promise.all([
    fetch(studio + "/"),
    fetch(studio + "/admin"),
    fetch(studio + "/dashboard_script.js"),
    fetch(studio + "/script.js")
  ]);
  assert.equal(homeRes.status, 200);
  assert.equal(adminRes.status, 200);
  assert.equal(dashJsRes.status, 200);
  assert.equal(scriptJsRes.status, 200);

  const adminHtml = await adminRes.text();
  for (const id of [
    "tab-inquiries", "tab-leads", "tab-suppressions", "tab-automation",
    "inquiries", "crm-leads", "suppressions-list", "notifications-list", "actions-list",
    "add-lead-form", "csv-preview-btn", "csv-commit-btn", "automation-settings-form"
  ]) {
    assert.ok(adminHtml.includes(`id="${id}"`), `Missing #${id} in dashboard.html`);
  }
  assert.ok(!adminHtml.includes('value="supervised"'));
});

test("automation daily quota resets cleanly across UTC day rollover", async t => {
  const quotas = new Map([["2026-12-07", { day_utc: "2026-12-07", used: 1, cap: 1 }]]);
  const locks = new Map();
  const mockDb = {
    async batch(stmts) {
      return Promise.all(stmts.map(s => s.run()));
    },
    prepare(sql) {
      const exec = (args = []) => ({
        async first() {
          if (sql.includes("FROM daily_quotas WHERE day_utc = ?")) {
            return quotas.get(args[0]) || null;
          }
          if (sql.includes("FROM automation_state WHERE key = 'owner_notifications_enabled'")) {
            return { value: "true" };
          }
          return null;
        },
        async all() {
          if (sql.includes("FROM automation_state")) {
            return { results: [{ key: "mode", value: "dry_run" }, { key: "daily_cap", value: "1" }] };
          }
          if (sql.includes("FROM leads l")) {
            return { results: [{ id: 10, business_name: "Rollover Shop", contact_method: "Email", contact_value: "r@example.com" }] };
          }
          return { results: [] };
        },
        async run() {
          if (sql.includes("INSERT INTO automation_locks")) {
            const [name, token, expires] = args;
            locks.set(name, { token, expires });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO daily_quotas")) {
            const [day, cap] = args;
            if (!quotas.has(day)) quotas.set(day, { day_utc: day, used: 0, cap });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("UPDATE daily_quotas SET used = used + 1")) {
            const [day] = args;
            const q = quotas.get(day);
            if (!q || q.used >= q.cap) return { meta: { changes: 0 } };
            q.used += 1;
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 1 } };
        }
      });
      return { ...exec(), bind: (...args) => exec(args) };
    }
  };

  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-07T23:59:50Z") });
  const day1 = await runAutomationBatch({ DB: mockDb }, { trigger: "test" });
  assert.equal(day1.status, "quota_exhausted");
  assert.equal(day1.processed, 0);

  t.mock.timers.tick(20_000); // Crosses into 2026-12-08T00:00:10Z
  const day2 = await runAutomationBatch({ DB: mockDb }, { trigger: "test" });
  assert.equal(day2.status, "ok");
  assert.equal(day2.processed, 1);
  assert.equal(quotas.get("2026-12-08").used, 1);
});
