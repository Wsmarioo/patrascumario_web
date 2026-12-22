import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import worker from "../src/worker.js";
import { resolveRegion } from "../src/regions.js";

const template = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

test("geo-tier lock blocks Tier-1 visitors from accessing RO pricing or spoofing cookies", async () => {
  // Tier-1 visitors cannot load RO even with a tampered cookie
  for (const [country, expected] of [["US", "US"], ["GB", "UK"], ["DE", "EU"]]) {
    const req = Object.assign(new Request("https://studio.test/", {
      headers: { cookie: "pm_region=RO; pm_region_confirmed=1" }
    }), { cf: { country } });
    assert.deepEqual(resolveRegion(req), { region: expected, confirmed: false });
  }

  // Tier-1 visitors can still switch among FX-equivalent Tier-1 currencies
  const tier1Switch = Object.assign(new Request("https://studio.test/", {
    headers: { cookie: "pm_region=UK; pm_region_confirmed=1" }
  }), { cf: { country: "US" } });
  assert.deepEqual(resolveRegion(tier1Switch), { region: "UK", confirmed: true });

  // Romanian visitors stay locked to RO even with a US cookie
  const roLocked = Object.assign(new Request("https://studio.test/", {
    headers: { cookie: "pm_region=US; pm_region_confirmed=1" }
  }), { cf: { country: "RO" } });
  assert.deepEqual(resolveRegion(roLocked), { region: "RO", confirmed: false });

  // GET /api/regions filters out RO/RON for Tier-1 IPs, even with unauthenticated ?preview_region=RO
  for (const path of ["/api/regions", "/api/regions?preview_region=RO"]) {
    const usRegionsRes = await worker.fetch(
      Object.assign(new Request("https://studio.test" + path), { cf: { country: "US" } }),
      {},
      {}
    );
    assert.equal(usRegionsRes.status, 200);
    const usBody = await usRegionsRes.text();
    assert.deepEqual(Object.keys(JSON.parse(usBody)).sort(), ["EU", "UK", "US"]);
    assert.ok(!usBody.includes("500 – 600") && !usBody.includes("RON"));
  }

  // GET /api/regions returns only RO for Romanian IPs (and ignores unauthenticated ?preview_region=US)
  const roRegionsRes = await worker.fetch(
    Object.assign(new Request("https://studio.test/api/regions?preview_region=US"), { cf: { country: "RO" } }),
    {},
    {}
  );
  assert.deepEqual(Object.keys(await roRegionsRes.json()), ["RO"]);

  // POST /api/region rejects cross-tier downgrade with 403 even with unauthenticated ?preview_region=RO
  const blockedPost = await worker.fetch(
    Object.assign(new Request("https://studio.test/api/region?preview_region=RO", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ region: "RO" })
    }), { cf: { country: "US" } }),
    {},
    {}
  );
  assert.equal(blockedPost.status, 403);

  // POST /api/region rejects RO -> US switch for public RO visitors
  const blockedRoUpgrade = await worker.fetch(
    Object.assign(new Request("https://studio.test/api/region", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ region: "US" })
    }), { cf: { country: "RO" } }),
    {},
    {}
  );
  assert.equal(blockedRoUpgrade.status, 403);

  // POST /api/region allows switching between FX-equivalent Tier-1 currencies
  const allowedPost = await worker.fetch(
    Object.assign(new Request("https://studio.test/api/region", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ region: "UK" })
    }), { cf: { country: "US" } }),
    {},
    {}
  );
  assert.equal(allowedPost.status, 200);

  // POST /api/inquiries ignores spoofed region: "RO" from a US IP and records "US"
  let capturedRegion = null;
  const mockDb = {
    async batch(stmts) {
      return Promise.all(stmts.map(s => s.run()));
    },
    prepare(sql) {
      const exec = (args = []) => ({
        async first() {
          if (sql.includes("INSERT INTO rate_limits")) return { count: 1, expires_at: Math.floor(Date.now() / 1000) + 900 };
          return null;
        },
        async run() {
          if (sql.includes("INSERT INTO inquiries")) capturedRegion = args[1];
          return { meta: { changes: 1 } };
        }
      });
      return { ...exec(), bind: (...args) => exec(args) };
    }
  };
  const spoofReq = Object.assign(new Request("https://studio.test/api/inquiries", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.42" },
    body: JSON.stringify({
      business: "Spoof Test Barber",
      link: "https://example.test/listing",
      contact_method: "Email",
      contact_value: "owner@example.com",
      notes: "",
      region: "RO"
    })
  }), { cf: { country: "US" } });
  const spoofRes = await worker.fetch(spoofReq, { DB: mockDb, RATE_LIMIT_SALT: "geo-test" }, {});
  assert.equal(spoofRes.status, 201);
  assert.equal(capturedRegion, "US");

  // Static public HTML never leaks RO/RON or regional pricing hints, and has no switcher inside pricing card
  assert.ok(!template.includes("România"));
  assert.ok(!template.includes('value="RO"'));
  assert.ok(!template.includes("regional pricing"));
  const pricingStart = template.indexOf('id="what-you-need"');
  const pricingSection = template.slice(pricingStart, template.indexOf("</section>", pricingStart));
  assert.ok(!pricingSection.includes("data-region-picker"));
});
