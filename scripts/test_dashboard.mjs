// Run with a local Chromium executable. All requests use synthetic fixtures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const browser = process.env.CHROMIUM_BIN || "chromium";
const dir = mkdtempSync(join(tmpdir(), "studio-dashboard-"));
const script = readFileSync("public/dashboard_script.js", "utf8");
const html = readFileSync("public/_admin/dashboard.html", "utf8")
  .replace(/<link[^>]*>/g, "").replace(/<script defer[^]*?<\/script>/, "").replace(/src="\/assets\/pm_logo.webp"/, "");

function exercise() {
  const rows = Array.from({ length: 125 }, (_, id) => ({
    id: id + 1, business_name: "Shop " + id, created_at: "2026-01-01",
    status: "New", qualification_reasons: "[]", contact_method: "Email", contact_value: "one@example.test", notes: ""
  }));
  // Simulate a same-origin tab receiving an opt-out signal in the offline fixture.
  const updates = new EventTarget();
  const signals = [];
  updates.postMessage = message => signals.push(message);
  globalThis.BroadcastChannel = class { constructor() { return updates; } };
  rows[0].outreach_eligible = 1;
  const messages = [
    { id: 1, direction: "inbound", subject: "Re: Website", lead_name: "Shop 1", match_status: "matched", classification: "interested", classification_source: "deterministic", sender: "owner@shop1.test", body_excerpt: "Yes send preview" },
    { id: 2, direction: "outbound_draft", subject: "Preview idea", lead_name: "Shop 2", match_status: "matched", draft_status: "draft", recipient: "owner@shop2.test", body_excerpt: "Would a quick preview help?" }
  ];
  const enrichmentRows = [
    { id: 10, business_name: "Shop 1", website_condition: "adequate", http_status: 200, reason: "verified_ok", final_url: "https://shop1.test", discovered_method: "Email", discovered_value: "found@shop1.test", review_status: "pending" }
  ];
  const autoState = {
    mode: "dry_run", daily_cap: "10", daily_used: "2", last_run_status: "ok:2 (cron)", last_run_at: "2026-12-07T20:00:00Z",
    automation_worker_last_status: "sync:disabled:ingested=0", automation_worker_last_run_at: "2026-12-07T20:05:00Z",
    enrichment_daily_limit: "10", ai_model_id: "gemini-2.5-flash", ai_monthly_budget_usd: "5.00",
    owner_notifications_enabled: "false", discovery_enabled: "false", enrichment_enabled: "false", gmail_sync_enabled: "false", ai_enabled: "false"
  };

  const failedWrites = [
    new Response("<html>Sign in</html>", { headers: { "Content-Type": "text/html" } }),
    Response.json({ success: false }),
    Response.json({ error: "Session expired" }, { status: 403 })
  ];
  let finishPreview;
  const imports = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input, "https://fixture.test");
    const method = init.method || "GET";
    if (url.pathname === "/api/admin/suppressions" && method === "POST") {
      throw new TypeError("Failed to fetch");
    }
    // Two queue records on separate API pages exercise partial PATCHes.
    if (method === "PATCH" && ["/api/admin/leads/3", "/api/admin/leads/125"].includes(url.pathname)) {
      const row = rows[Number(url.pathname.split("/").pop()) - 1];
      const patch = JSON.parse(init.body);
      if (row.version !== patch.version) return Response.json({ error: "Stale" }, { status: 409 });
      Object.assign(row, patch, { version: row.version + 1 });
      return Response.json({ lead: row });
    }
    if (url.pathname === "/api/admin/leads/1" && method === "PATCH") {
      return Response.json({error:"Stale lead version"}, {status:409});
    }
    if (url.pathname === "/api/admin/leads/2" && method === "PATCH") {
      Object.assign(rows[1], JSON.parse(init.body), {outreach_eligible: 0});
      return Response.json({lead: rows[1]});
    }
    if (url.pathname === "/api/admin/leads/import") {
      const {csv, dryRun} = JSON.parse(init.body);
      if (dryRun) await new Promise(resolve => { finishPreview = resolve; });
      else {
        imports.push(csv);
        return Response.json({valid:1, total:1, inserted:1, duplicates:0, invalid:0, suppressed:1, rows:[
          {row:1, business_name:"Shop B", outcome:"suppressed", status:"Opted Out"}
        ]});
      }
      return Response.json({valid:1, total:1, inserted:1, duplicates:0, invalid:0, suppressed:0, rows:[
        {row:1, business_name:"Shop B", outcome:"valid_shared_contact", status:"Contacted", reason:"Shares contact with another business"}
      ]});
    }
    if (url.pathname === "/api/admin/inquiries/125" && method === "PATCH") {
      if (failedWrites.length) return failedWrites.shift();
      Object.assign(rows[124], JSON.parse(init.body));
      return Response.json({ success: true });
    }
    if (url.pathname === "/api/admin/messages") {
      return Response.json({ messages, syncStates: [{ mailbox_id: "default_gmail", sync_status: "idle", history_cursor: "100", last_sync_at: "2026-12-07T20:00:00Z", last_error: "" }], aiSpend: { calls: 1, monthly_cost_usd: 0.0012 } });
    }
    if (url.pathname === "/api/admin/messages/2" && method === "PATCH") {
      messages[1].draft_status = "approved_manual";
      return Response.json({ message: messages[1] });
    }
    if (url.pathname === "/api/admin/discovery") {
      return Response.json({
        runs: [{ id: 1, source_name: "curated_fixture", status: "completed", fetched_count: 5, qualified_count: 3, imported_count: 3, duplicate_count: 1, excluded_count: 1 }],
        provenance: [{ id: 1, lead_id: 1, business_name: "Shop 1", source_name: "curated_fixture", source_record_id: "rec_1", permitted_use: "manual_review", outreach_eligible: 0, evidence_url: "https://shop1.test" }]
      });
    }
    if (url.pathname === "/api/admin/enrichment") {
      return Response.json({ results: enrichmentRows, summary: { total: 1, pending: enrichmentRows.filter(r => r.review_status === "pending").length } });
    }
    if (url.pathname === "/api/admin/enrichment/10" && method === "PATCH") {
      enrichmentRows[0].review_status = "accepted";
      return Response.json({ result: enrichmentRows[0] });
    }
    if (url.pathname === "/api/admin/automation" && method === "GET") {
      return Response.json({
        state: autoState, notifications: [], actions: [],
        aiUsage: { monthly: { calls: 1, cost_usd: 0.0012, budget_usd: Number(autoState.ai_monthly_budget_usd) }, logs: [{ status: "completed", task_type: "draft_outreach", model_id: "gemini-2.5-flash", input_tokens: 120, output_tokens: 60, estimated_cost_usd: 0.0012 }] },
        operationalAlerts: { pending_drafts: 1, pending_enrichments: 1, failed_or_held_notifications: 0, sync_errors: [], migration_reviews: [] }
      });
    }
    if (url.pathname === "/api/admin/automation" && method === "PATCH") {
      const body = JSON.parse(init.body || "{}");
      for (const [k, v] of Object.entries(body)) autoState[k] = String(v);
      return Response.json({ state: autoState });
    }
    const start = Number(url.searchParams.get("offset"));
    const filtered = rows.filter(row => row.business_name.includes(url.searchParams.get("q") || ""));
    const page = filtered.slice(start, start + 100);
    return Response.json({
      leads: page, inquiries: page, total: filtered.length,
      counts: { total: 125, new: 125, progress: 0, won: 0, qualified: 0, eligible: 0, contacted: 0, converted: 0 }
    });
  };

  window.onload = async () => {
    const wait = () => new Promise(resolve => setTimeout(resolve, 40));
    const el = id => document.getElementById(id);
    await wait();
    if (el("total").textContent !== "125") return;
    el("inquiry-next").click(); await wait();
    if (el("inquiries").children.length !== 25 || !el("inquiry-next").disabled) return;
    el("search").value = "Shop 124"; el("search").dispatchEvent(new Event("input")); await wait();
    if (el("inquiries").children.length !== 1) return;

    const edit = el("inquiries").querySelector("form");
    const notes = edit.elements.admin_notes;
    notes.value = "Keep this synthetic note";
    for (let attempt = 0; attempt < 3; attempt++) {
      edit.requestSubmit(); await wait();
      if (!edit.isConnected || notes.disabled || notes.value !== "Keep this synthetic note") return;
      if (!edit.querySelector(".row-status").textContent.includes("could not")) return;
    }
    edit.requestSubmit(); await wait();
    if (edit.isConnected || el("inquiries").querySelector("textarea").value !== "Keep this synthetic note") return;

    // Saving a second inquiry must not discard a separate unfinished edit.
    el("search").value = "Shop 12"; el("search").dispatchEvent(new Event("input")); await wait();
    const draft = el("inquiries").querySelector("form");
    draft.elements.admin_notes.value = "Still editing";
    draft.elements.status.value = "Replied";
    draft.elements.admin_notes.dispatchEvent(new Event("input", { bubbles: true }));
    el("search").value = "Shop 124"; el("search").dispatchEvent(new Event("input")); await wait();
    if (draft.isConnected || el("inquiries").children.length !== 1) return;
    const other = el("inquiries").querySelector("form");
    other.elements.admin_notes.value = "Another save";
    other.requestSubmit(); await wait();
    el("search").value = "Shop 12"; el("search").dispatchEvent(new Event("input")); await wait();
    const refreshed = el("inquiries").querySelectorAll("form");
    if (refreshed[0].elements.admin_notes.value !== "Still editing" || refreshed[0].elements.status.value !== "Replied") return;
    if (rows[12].admin_notes || rows[12].status !== "New" || rows[124].admin_notes !== "Another save") return;

    document.querySelector("[data-tab=leads]").click(); await wait();
    // A delayed preview must never authorize a different CSV.
    const csv = el("csv-text"), confirmImport = el("csv-commit-btn");
    // A slow file read must not be invalidated by an early preview click.
    const file = el("csv-file"), previewButton = el("csv-preview-btn");
    let finishRead, failRead;
    Object.defineProperty(file, "files", {configurable:true, value:[{
      text: () => new Promise((resolve, reject) => { finishRead = resolve; failRead = reject; })
    }]});
    file.dispatchEvent(new Event("change"));
    if (!previewButton.disabled || !confirmImport.disabled) return;
    previewButton.click();
    finishRead("business_name\nShop A"); await wait();
    if (previewButton.disabled || csv.value !== "business_name\nShop A" || !confirmImport.disabled) return;
    file.dispatchEvent(new Event("change"));
    failRead(new Error("Read failed")); await wait();
    if (previewButton.disabled || !el("csv-status").textContent.includes("Could not read")) return;
    file.dispatchEvent(new Event("change"));
    csv.value = "business_name\nShop A";
    csv.dispatchEvent(new Event("input"));
    finishRead("business_name\nOld"); await wait();
    delete file.files;
    if (previewButton.disabled || csv.value !== "business_name\nShop A") return;
    el("csv-preview-btn").click();
    csv.value = "business_name\nShop B";
    csv.dispatchEvent(new Event("input"));
    finishPreview(); await wait();
    if (!confirmImport.disabled || el("csv-preview-results").textContent) return;
    confirmImport.click();
    if (imports.length) return;
    el("csv-preview-btn").click(); finishPreview(); await wait();
    const preview = el("csv-preview-results").textContent;
    if (!preview.includes("Contacted") || !preview.includes("Shares contact with another business")) return;
    confirmImport.click(); await wait();
    if (imports.length !== 1 || imports[0] !== csv.value || csv.disabled || !confirmImport.disabled) return;
    const finalRows = el("csv-preview-results").textContent;
    if (!finalRows.includes("Suppressed: 1") || !finalRows.includes("Opted Out") || finalRows.includes("Contacted")) return;
    el("crm-next").click(); await wait();
    if (el("crm-leads").children.length !== 25) return;
    el("crm-prev").click(); await wait();
    if (el("crm-leads").children.length !== 100) return;

    const siblingNote = el("crm-leads").children[0].querySelector("[name=notes]");
    siblingNote.value = "Still drafting";
    siblingNote.dispatchEvent(new Event("input", { bubbles: true }));

    // A pending save must not accept edits that its refresh will discard.
    const pending = el("crm-leads").children[1].querySelector("form");
    pending.elements.notes.value = "Keep my note";
    pending.requestSubmit();
    if (!pending.elements.notes.disabled || !pending.querySelector('[type=submit]').disabled) return;
    await wait();
    const savedNote = el("crm-leads").children[1].querySelector("[name=notes]");
    if (pending.isConnected || savedNote.disabled || savedNote.value !== "Keep my note") return;

    const sibling = el("crm-leads").children[0];
    if (sibling.querySelector("[name=notes]").value !== "Still drafting" || rows[0].notes) return;
    if (sibling.querySelector(".row-status").textContent !== "Unsaved note") return;
    rows[0].version = 2;
    rows[0].notes = "Saved elsewhere";

    // A status opt-out must notify other tabs just like the Suppress button.
    for (const status of ["Qualified", "Opted Out"]) {
      const card = el("crm-leads").children[1];
      card.querySelector("[name=status]").value = status;
      card.querySelector('button[type="submit"]').click(); await wait();
      if (rows[1].status !== status || signals.length !== Number(status === "Opted Out")) return;
    }
    if (signals[0] !== "refresh") return;
    const stale = el("crm-leads").firstElementChild;
    stale.querySelector('button[type="submit"]').click(); await wait();
    if (stale.querySelector(".crm-elig").textContent !== "Recheck before contact" ||
        !stale.querySelector('button[type="submit"]').disabled ||
        stale.querySelector("[name=outreach_eligible]").checked) return;
    document.querySelector("[data-tab=leads]").click(); await wait();
    const first = el("crm-leads").firstElementChild;
    if (first.querySelector(".crm-elig").textContent !== "Eligible") return;
    if (first.querySelector("[name=notes]").value !== "Saved elsewhere" ||
        !first.querySelector(".row-status").textContent.includes("Still drafting")) return;
    first.querySelector("[name=notes]").value = "Unfinished";
    rows[0].outreach_eligible = 0;
    rows[0].eligibility_basis = "suppressed";
    updates.dispatchEvent(new MessageEvent("message", { data: "refresh" }));
    if (first.querySelector("[name=notes]").value !== "Unfinished" ||
        !first.querySelector('button[type="submit"]').disabled ||
        first.querySelector("[name=outreach_eligible]").checked ||
        first.querySelector(".crm-elig").textContent !== "Recheck before contact") return;
    document.querySelector("[data-tab=leads]").click(); await wait();
    if (el("crm-leads").querySelector(".crm-elig").textContent !== "Ineligible (suppressed)") return;

    // Revoking permission without an opt-out also invalidates other tabs.
    rows[1].status = "Qualified";
    rows[1].outreach_eligible = 1;
    updates.dispatchEvent(new MessageEvent("message", { data: "refresh" }));
    document.querySelector("[data-tab=leads]").click(); await wait();
    const revoke = el("crm-leads").children[1].querySelector("form");
    if (!revoke.elements.outreach_eligible.checked) return;
    revoke.elements.outreach_eligible.checked = false;
    revoke.requestSubmit(); await wait();
    if (signals.length !== 2 || signals[1] !== "refresh") return;

    // A lost suppression receipt must invalidate approvals without claiming success.
    const suppression = el("add-suppression-form");
    suppression.elements.value.value = "lost@example.test";
    suppression.requestSubmit(); await wait();
    if (signals.length !== 3 || signals[2] !== "refresh" ||
        !el("suppression-form-status").textContent.includes("Save unconfirmed") ||
        suppression.elements.value.value !== "lost@example.test" ||
        el("crm-eligible").textContent !== "—") return;

    // Exercise Conversations & Draft review
    document.querySelector("[data-tab=conversations]").click(); await wait();
    if (el("conv-total").textContent !== "2" || el("conv-pending-drafts").textContent !== "1") return;
    const approveBtn = [...el("messages-list").querySelectorAll("button")].find(b => b.textContent === "Approve manual");
    if (!approveBtn) return;
    approveBtn.click(); await wait();
    if (el("conv-pending-drafts").textContent !== "0") return;

    // Exercise Discovery & Enrichment review
    document.querySelector("[data-tab=discovery]").click(); await wait();
    if (el("enrich-pending-count").textContent !== "1" || el("disc-runs-count").textContent !== "1") return;
    const acceptEnrichBtn = [...el("enrichment-list").querySelectorAll("button")].find(b => b.textContent === "Accept contact");
    if (!acceptEnrichBtn) return;
    acceptEnrichBtn.click(); await wait();
    if (el("enrich-pending-count").textContent !== "0") return;

    // Exercise Automation controls & status
    document.querySelector("[data-tab=automation]").click(); await wait();
    if (el("auto-live-send-val").textContent !== "DISABLED") return;
    const autoForm = el("automation-settings-form");
    autoForm.elements.enrichment_enabled.checked = true;
    autoForm.dispatchEvent(new Event("submit")); await wait();
    if (autoState.enrichment_enabled !== "true") return;

    // Exercise the queue without navigating to WhatsApp.
    const batch = "batch:wave2_uk_barber";
    const day = new Date().toISOString().slice(0, 10);
    const mobile = { business_name: "LEO'S BARBER", city: "London", contact_method: "Phone",
      contact_value: "447700900001", status: "Discovered", website_condition: "none",
      notes: batch, reviews_count: 423, version: 1 };
    Object.assign(rows[2], mobile);
    Object.assign(rows[3], mobile, { contact_value: "442079460001" });
    Object.assign(rows[4], mobile, { notes: "Not Working" });
    Object.assign(rows[124], mobile, { country: "RO", niche: "clinic_gym", contact_value: "40712345678", website_condition: "broken" });
    document.querySelector("[data-tab=leads]").click(); await wait();
    el("queue-refresh").click(); await wait();
    const ready = el("queue-presets").querySelector("[value=ready]");
    ready.click();
    const count = () => Number(ready.querySelector("b").textContent);
    const row = () => el("crm-leads").firstElementChild;
    const link = () => row().querySelector(".queue-wa");
    if (count() !== 2 || !link().href.includes("LEO%27S%20BARBER") ||
        !link().href.includes("423") || el("crm-leads").children.length !== 2) return;
    const template = row().querySelector(".queue-template");
    template.value = "price";
    template.dispatchEvent(new Event("change"));
    if (!link().href.includes("%C2%A3320")) return;
    row().querySelector(".queue-preview").click();
    const waDraft = row().querySelector(".queue-message");
    waDraft.value = "Edited & ready";
    waDraft.dispatchEvent(new Event("input"));
    if (waDraft.hidden || new URL(link().href).searchParams.get("text") !== waDraft.value) return;
    row().querySelector(".queue-contact").click(); await wait();
    if (count() !== 1 || rows[2].status !== "Contacted" ||
        rows[2].notes !== batch + " | WA opener sent " + day) return;
    const demoSelect = row().querySelector(".queue-template");
    demoSelect.value = "demo";
    demoSelect.dispatchEvent(new Event("change"));
    if (!new URL(link().href).searchParams.get("text").includes("/clinic_gym_v1/?lang=ro")) return;
    row().querySelector(".queue-bad").click(); await wait();
    if (count() || rows[124].status !== "Discovered" ||
        rows[124].notes !== batch + " | WA number not working (" + day + ")") return;
    el("queue-presets").querySelector("[value=landline]").click();
    if (el("crm-leads").children.length !== 1 || link().hasAttribute("href")) return;

    el("toggle-filters").click();
    if (el("toggle-filters").getAttribute("aria-expanded") !== "true") return;
    el("crm-search").value = "Nonexistent";
    el("crm-search").dispatchEvent(new Event("input"));
    if (row() || el("active-filters").textContent !== "(1)") return;
    el("clear-queue").click();
    if (el("active-filters").textContent) return;
    if (el("crm-search").value || !row() || el("queue-presets").querySelector("[value=all]").getAttribute("aria-pressed") !== "true") return;
    if (el("crm-leads").children[4].querySelector(".queue-wa").hasAttribute("href")) return;
    document.body.dataset.audit = "passed";
  };
}

try {
  const file = join(dir, "dashboard.html");
  writeFileSync(file, html.replace("</body>", () => "<script>(" + exercise.toString() + ")()</script><script>" + script + "</script></body>"));
  const dom = execFileSync(browser, ["--headless", "--disable-gpu", "--disable-background-networking", "--no-sandbox",
    "--host-resolver-rules=MAP * ~NOTFOUND", "--user-data-dir=" + join(dir, "profile"), "--virtual-time-budget=4000",
    "--dump-dom", pathToFileURL(file).href], { maxBuffer: 12_000_000, encoding: "utf8", timeout: 30000 });
  assert.match(dom.slice(0, 2000), /data-audit="passed"/);
  console.log("Dashboard inquiry save recovery, pagination, totals, outreach queue, conversations, discovery/enrichment, and automation controls passed in Chromium.");
} finally { rmSync(dir, { recursive: true, force: true }); }
