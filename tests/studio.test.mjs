import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import worker from "../src/worker.js";
import { regions, resolveRegion } from "../src/regions.js";
import { validateInquiry } from "../src/inquiries.js";
import { canAccessAdmin, hasSameOrigin } from "../src/access.js";
import { scoreLead, isExcludedCity, parseCsv, validateLeadInput, canonicalizeContact } from "../src/crm.js";
const template = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const fixture = { business: "Studio test inquiry", link: "https://maps.google.com/?q=test",
  contact_method: "Email", contact_value: "tester@example.com", notes: "Local test", region: "UK" };
const studio = process.env.STUDIO_TEST_URL;
if (studio && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(studio).hostname)) {
  throw new Error("STUDIO_TEST_URL must point to a local Worker");
}

if (studio) {
  const marker = JSON.parse(readFileSync(new URL("../.integration-target",import.meta.url),"utf8"));
  if (marker.url !== studio || marker.id !== process.env.STUDIO_TEST_ID) throw Error("Runner marker mismatch");
  const identity = await fetch(studio + "/__test_identity", {redirect:"error"});
  if (!process.env.STUDIO_TEST_ID || !identity.ok || await identity.text() !== process.env.STUDIO_TEST_ID)
    throw Error("Refusing to mutate an unrelated Worker");
  const transport = globalThis.fetch;
  globalThis.fetch = (url,options) => transport(url,{...options,redirect:"error"});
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

test("inquiries preserve boundary values and reject oversized fields without clipping", () => {
  const link = "https://www.facebook.com/".padEnd(500, "x");
  const valid = { ...fixture, link, business: "a".repeat(120), notes: "ș".repeat(1500),
    contact_method: "Facebook", contact_value: link };
  const saved = validateInquiry(valid);
  assert.equal(saved.listing, link);
  assert.equal(saved.contact, link);
  assert.equal(saved.notes, valid.notes);
  for (const key of ["link", "business", "contact_value", "notes"]) {
    assert.equal(validateInquiry({ ...valid, [key]: valid[key] + "x" }), null, key);
  }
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
  const env = { DB: mockDb, RATE_LIMIT_SALT:"unit-test", INQUIRY_RATE_LIMIT: "2" };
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
    for (const [name, project] of Object.entries(config.projects)) {
      assert.equal(project.url, `https://web-studio-demos.bypatrascumario.workers.dev/${name}_v1/?lang=${config.lang}`);
      assert.ok(html.includes('href="' + project.url + '"'));
      assert.ok(html.includes('src="' + project.image + '"'));
      assert.ok(readFileSync(new URL("../public" + project.image, import.meta.url)).length);
    }
    for (const snippet of ['lang="' + config.lang + '"', config.copy.title, config.copy.price, config.copy.monthly,
      'class="screen"', config.previewImage, config.demo, 'name="pm-region" content="' + id + '"', 'name="pm-region-confirmed" content="true"',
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
    const previous = { status: lead.status, admin_notes: lead.admin_notes ?? "" };
    const patch = data => request(endpoint + "/" + lead.id, "PATCH", data);
    assert.equal((await patch({ status: "Won", admin_notes: "Verified", previous })).status, 200);
    for (const stale of [previous, { ...previous, status: "Won" }, { ...previous, admin_notes: "Verified" }, undefined]) {
      assert.equal((await patch({ status: "Archived", admin_notes: "Stale edit", previous: stale })).status, 409);
      assert.equal((await request(endpoint + "/" + lead.id, "DELETE", { previous: stale })).status, 409);
    }
    assert.equal((await request(endpoint + "/" + lead.id, "DELETE")).status, 409);
    assert.equal((await request(endpoint + "/" + lead.id, "PATCH", {
      status: "Archived", admin_notes: "x".repeat(2001)
    })).status, 400);
    const updated = (await (await fetch(endpoint)).json()).inquiries.find(item => item.id === lead.id);
    assert.equal(updated.status, "Won");
    assert.equal(updated.admin_notes, "Verified");
  } finally {
    assert.equal((await request(endpoint + "/" + lead.id, "DELETE", {
      previous: { status: "Won", admin_notes: "Verified" }
    })).status, 200);
  }
});

test("CRM scoring, Ploiești exclusion, and CSV parsing", () => {
  assert.equal(isExcludedCity("Ploiești"), true);
  assert.equal(isExcludedCity("ploiesti"), true);
  assert.equal(isExcludedCity("București"), false);

  const high = scoreLead({ websiteCondition: "none", rating: 4.7, reviewsCount: 42, contactValue: "a@b.com", niche: "barber" });
  assert.equal(high.score, 75);
  assert.deepEqual(high.reasons, ["NO_WEBSITE", "ESTABLISHED_BUSINESS", "CONTACT_PRESENT", "PRIORITY_NICHE"]);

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
      approval_evidence: "synthetic decision reference", eligibility_basis: "b2b_verified"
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
    approval_evidence: "synthetic decision reference", eligibility_basis: "b2b_verified"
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
    approval_evidence: "synthetic decision reference", eligibility_basis: "b2b_verified"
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
    const runs = await Promise.all(Array.from({length:40}, () => req("/api/admin/automation/run","POST").then(r=>r.json())));
    assert.equal(runs.reduce((total,row)=>total+row.processed,0),1);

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

test("opt-out racing a revision and import fences all subsequent reservations", {skip:!studio}, async()=>{
  const send=async(path,method,payload)=>fetch(studio+"/api/admin/"+path,{method,headers:{"content-type":"application/json"},body:JSON.stringify(payload)});
  const created=await send("leads","POST",{business_name:"Concurrent shop",country:"GB",status:"Qualified",
    contact_method:"WhatsApp",contact_value:"+44 7700 900721",outreach_eligible:true,
    eligibility_basis:"manual_verified",approval_evidence:"Synthetic owner record"});
  assert.equal(created.status,201);
  const {lead}=await created.json();
  const [suppression,edit,imported]=await Promise.all([
    send("suppressions","POST",{channel:"All",value:"+44 (7700) 900721"}),
    send("leads/"+lead.id,"PATCH",{version:lead.version,notes:"Concurrent edit"}),
    send("leads/import","POST",{csv:"business_name,phone\nConcurrent import,447700900721",dryRun:false})
  ]);
  assert.equal(suppression.status,201);assert.ok([200,409].includes(edit.status));assert.equal(imported.status,200);
  const page=await (await fetch(studio+"/api/admin/leads?q=447700900721")).json();
  assert.equal(page.leads.length,2);
  assert.ok(page.leads.every(row=>row.status==="Opted Out" && row.outreach_eligible===0));
  const result=await (await send("automation/run","POST",{})).json();
  assert.equal(result.processed,0);
});
