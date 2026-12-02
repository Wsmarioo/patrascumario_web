import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import worker from "../src/worker.js";
import { regions, resolveRegion } from "../src/regions.js";
import { validateInquiry } from "../src/inquiries.js";
import { canAccessAdmin } from "../src/access.js";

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
