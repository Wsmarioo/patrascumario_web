const endpoint = "/api/admin/inquiries";
const crmLeadsEndpoint = "/api/admin/leads";
const crmImportEndpoint = "/api/admin/leads/import";
const suppressionsEndpoint = "/api/admin/suppressions";
const automationEndpoint = "/api/admin/automation";

const statuses = ["New", "Replied", "Preview Sent", "Won", "Archived"];
const crmStatuses = ["Discovered", "Verified", "Qualified", "Contacted", "In Discussion", "Converted", "Rejected", "Cold", "Opted Out"];

const template = document.querySelector("#lead-template");
const container = document.querySelector("#inquiries");
const filters = document.querySelector("#filters");
const search = document.querySelector("#search");
const feedback = document.querySelector("#admin-feedback");
const cards = new Map();
let leads = [];
let filter = "All";

async function api(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Request failed");
  return data;
}

function setLink(anchor, value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:", "mailto:"].includes(url.protocol)) return;
    anchor.href = url.href;
    if (url.protocol !== "mailto:") anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
  } catch {
    // Keep invalid links from legacy records inert.
  }
}

/* ---------- Tabs ---------- */
const tabButtons = document.querySelectorAll(".tab-btn");
const tabPanels = {
  inquiries: document.querySelector("#tab-inquiries"),
  leads: document.querySelector("#tab-leads"),
  suppressions: document.querySelector("#tab-suppressions"),
  automation: document.querySelector("#tab-automation")
};
let crmLoaded = false;
let suppressionsLoaded = false;
let automationLoaded = false;

for (const btn of tabButtons) {
  btn.addEventListener("click", () => {
    const target = btn.dataset.tab;
    for (const b of tabButtons) b.setAttribute("aria-pressed", String(b === btn));
    for (const [name, panel] of Object.entries(tabPanels)) panel.hidden = name !== target;
    if (target === "leads" && !crmLoaded) loadCrmLeads();
    if (target === "suppressions" && !suppressionsLoaded) loadSuppressions();
    if (target === "automation" && !automationLoaded) loadAutomation();
  });
}

/* ---------- Inquiries (preserved) ---------- */
const pageSize = 100;
function pager(name,load) {
  let offset = 0, sequence = 0;
  const prev = document.getElementById(name+"-prev"), next = document.getElementById(name+"-next");
  prev.onclick = () => { offset=Math.max(0,offset-pageSize); load(); };
  next.onclick = () => { offset+=pageSize; load(); };
  return {
    start(reset) { if(reset) offset=0; return {sequence:++sequence,offset}; },
    accept(page,total) {
      if(page.sequence!==sequence) return false;
      if(offset>0 && offset>=total) { offset=Math.max(0,Math.floor((total-1)/pageSize)*pageSize); load(); return false; }
      prev.disabled=offset===0; next.disabled=offset+pageSize>=total; return true;
    }
  };
}
const inquiryPages=pager("inquiry",loadInquiries);
async function loadInquiries(reset=false) {
  const page=inquiryPages.start(reset);
  const params=new URLSearchParams({limit:pageSize,offset:page.offset,q:search.value,status:filter==="All"?"":filter});
  try {
    const data=await api(endpoint+"?"+params);
    if(!inquiryPages.accept(page,data.total)) return;
    container.replaceChildren(); cards.clear(); leads=data.inquiries;
    for(const lead of leads) renderLead(lead);
    for(const [id,value] of Object.entries(data.counts)) document.getElementById(id).textContent=value;
    feedback.textContent=leads.length+" shown of "+data.total;
  } catch { feedback.textContent="Could not load inquiries."; }
}

function renderLead(lead) {
  const card = template.content.firstElementChild.cloneNode(true);
  const find = selector => card.querySelector(selector);
  find("h2").textContent = lead.business_name;
  find("time").dateTime = lead.created_at;
  find("time").textContent = new Date(lead.created_at).toLocaleDateString();
  find(".badge").textContent = lead.region;
  setLink(find(".listing"), lead.listing_url);
  find(".method").textContent = lead.contact_method;
  find(".contact-value").textContent = lead.contact_value;
  const href = {
    Email: "mailto:" + encodeURIComponent(lead.contact_value).replace("%40", "@"),
    WhatsApp: "https://wa.me/" + lead.contact_value,
    Facebook: lead.contact_value
  }[lead.contact_method];
  setLink(find(".contact-value"), href);
  find(".client-notes").textContent = lead.notes || "";
  const form = find("form");
  const status = form.elements.status;
  const notes = form.elements.admin_notes;
  const localFeedback = find(".row-status");
  for (const value of statuses) status.add(new Option(value, value));
  status.value = lead.status;
  notes.value = lead.admin_notes || "";
  find(".copy").addEventListener("click", async event => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(lead.contact_value);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Copy unavailable";
    }
  });

  async function change(method, body) {
    const controls = [...form.elements];
    if (controls.some(control => control.disabled)) return;
    controls.forEach(control => { control.disabled = true; });
    localFeedback.textContent = "Saving…";
    try {
      await api(endpoint + "/" + lead.id, {
        method, headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined
      });
      if (body) {
        Object.assign(lead, body);
        status.value = lead.status;
        localFeedback.textContent = "Saved";
      } else {
        leads = leads.filter(item => item.id !== lead.id);
        cards.delete(lead.id);
        card.remove();
      }
      await loadInquiries();
    } catch {
      localFeedback.textContent = "The change could not be saved. Try again.";
    } finally {
      controls.forEach(control => { control.disabled = false; });
    }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    change("PATCH", { status: status.value, admin_notes: notes.value });
  });
  find(".archive").addEventListener("click", () => change("PATCH", { status: "Archived", admin_notes: notes.value }));
  find(".delete").addEventListener("click", () => {
    if (confirm("Permanently delete this inquiry?")) change("DELETE");
  });
  cards.set(lead.id, card);
  container.append(card);
}

for (const value of ["All", ...statuses]) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = value;
  button.setAttribute("aria-pressed", String(value === filter));
  button.addEventListener("click", () => {
    filter = value;
    for (const option of filters.children) option.setAttribute("aria-pressed", String(option === button));
    loadInquiries(true);
  });
  filters.append(button);
}
search.addEventListener("input", () => loadInquiries(true));
loadInquiries();

/* ---------- CRM Leads ---------- */
const crmTemplate = document.querySelector("#crm-lead-template");
const crmContainer = document.querySelector("#crm-leads");
const crmFeedback = document.querySelector("#crm-feedback");
const crmFilterStatus = document.querySelector("#crm-filter-status");
const crmFilterNiche = document.querySelector("#crm-filter-niche");
const crmFilterEligible = document.querySelector("#crm-filter-eligible");
const crmSearch = document.querySelector("#crm-search");
let crmLeads = [];
let crmCounts = { total: 0, qualified: 0, eligible: 0, contacted: 0, converted: 0 };

function updateCrmSummary() {
  document.getElementById("crm-total").textContent = crmCounts.total;
  document.getElementById("crm-qualified").textContent = crmCounts.qualified;
  document.getElementById("crm-eligible").textContent = crmCounts.eligible;
  document.getElementById("crm-contacted").textContent = crmCounts.contacted;
  document.getElementById("crm-converted").textContent = crmCounts.converted;
}

function renderCrmLeads(totalFiltered = crmLeads.length) {
  crmContainer.replaceChildren();
  crmFeedback.textContent = crmLeads.length
    ? `Showing ${crmLeads.length} of ${totalFiltered} matching lead(s)`
    : "No leads match this filter.";
  updateCrmSummary();

  for (const lead of crmLeads) {
    const card = crmTemplate.content.firstElementChild.cloneNode(true);
    const find = sel => card.querySelector(sel);
    find("h2").textContent = lead.business_name;
    find(".crm-niche").textContent = lead.niche;
    find(".crm-score").textContent = `Score: ${lead.qualification_score}`;
    find(".crm-elig").textContent = lead.outreach_eligible ? "Eligible" : `Ineligible (${lead.eligibility_basis || "review"})`;
    find(".crm-loc").textContent = [lead.city, lead.country].filter(Boolean).join(", ") || "Location unset";

    const siteLink = find(".crm-website");
    if (lead.website_url) {
      setLink(siteLink, lead.website_url);
      siteLink.hidden = false;
    }

    find(".method").textContent = lead.contact_method;
    find(".contact-value").textContent = lead.contact_value || "(no contact)";
    let reasonsText = "";
    try {
      const reasons = JSON.parse(lead.qualification_reasons || "[]");
      if (reasons.length) reasonsText = reasons.join(", ");
    } catch { /* ignore */ }
    find(".crm-reasons").textContent = reasonsText;

    const form = find("form");
    const statusSel = form.elements.status;
    for (const s of crmStatuses) statusSel.add(new Option(s, s));
    statusSel.value = lead.status;
    form.elements.website_condition.value = lead.website_condition;
    if (form.elements.eligibility_basis) {
      const basisOpt = [...form.elements.eligibility_basis.options].some(o => o.value === lead.eligibility_basis);
      form.elements.eligibility_basis.value = basisOpt ? lead.eligibility_basis : "pending_review";
    }
    form.elements.approval_evidence.value = lead.approval_evidence || "";
    form.elements.outreach_eligible.checked = Boolean(lead.outreach_eligible);
    form.elements.notes.value = lead.notes || "";
    const rowStatus = find(".row-status");

    form.addEventListener("submit", async event => {
      event.preventDefault();
      rowStatus.textContent = "Saving…";
      try {
        const res = await api(`${crmLeadsEndpoint}/${lead.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            version: lead.version,
            status: statusSel.value,
            website_condition: form.elements.website_condition.value,
            approval_evidence: form.elements.approval_evidence.value,
            eligibility_basis: form.elements.eligibility_basis?.value,
            outreach_eligible: form.elements.outreach_eligible.checked,
            notes: form.elements.notes.value
          })
        });
        Object.assign(lead, res.lead);
        rowStatus.textContent = "Saved";
        await loadCrmLeads();
      } catch (err) {
        rowStatus.textContent = err.message;
      }
    });

    find(".suppress").addEventListener("click", async () => {
      if (!lead.contact_value) {
        rowStatus.textContent = "No contact value to suppress.";
        return;
      }
      if (!confirm(`Suppress ${lead.contact_method}: ${lead.contact_value}?`)) return;
      rowStatus.textContent = "Suppressing…";
      try {
        await api(suppressionsEndpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ channel: lead.contact_method, value: lead.contact_value, reason: "opt_out" })
        });
        suppressionsLoaded = false;
        await loadCrmLeads();
      } catch (err) {
        rowStatus.textContent = err.message;
      }
    });

    find(".delete").addEventListener("click", async () => {
      if (!confirm("Delete this lead?")) return;
      try {
        await api(`${crmLeadsEndpoint}/${lead.id}`, { method: "DELETE" });
        await loadCrmLeads();
      } catch (err) {
        rowStatus.textContent = err.message;
      }
    });

    crmContainer.append(card);
  }
}

const crmPages=pager("crm",loadCrmLeads);
async function loadCrmLeads(reset=false) {
  const page=crmPages.start(reset);
  crmFeedback.textContent = "Loading leads…";
  try {
    const params = new URLSearchParams({ limit: pageSize, offset: page.offset });
    if (crmFilterStatus.value) params.set("status", crmFilterStatus.value);
    if (crmFilterNiche.value) params.set("niche", crmFilterNiche.value);
    if (crmFilterEligible.value !== "") params.set("eligible", crmFilterEligible.value);
    if (crmSearch.value.trim()) params.set("q", crmSearch.value.trim());
    const data = await api(`${crmLeadsEndpoint}?${params.toString()}`);
    if (!crmPages.accept(page,data.total)) return;
    crmLeads = data.leads;
    if (data.counts) crmCounts = data.counts;
    crmLoaded = true;
    renderCrmLeads(data.total);
  } catch (err) {
    crmFeedback.textContent = `Could not load leads: ${err.message}`;
  }
}

for (const el of [crmFilterStatus, crmFilterNiche, crmFilterEligible]) {
  el.addEventListener("change", loadCrmLeads);
}
crmSearch.addEventListener("input", loadCrmLeads);

const addLeadForm = document.querySelector("#add-lead-form");
const addLeadStatus = document.querySelector("#add-lead-status");
addLeadForm.addEventListener("submit", async event => {
  event.preventDefault();
  addLeadStatus.textContent = "Creating…";
  try {
    const payload = Object.fromEntries(new FormData(addLeadForm));
    const res = await api(crmLeadsEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });

    addLeadForm.reset();
    addLeadStatus.textContent = "Lead created.";
    await loadCrmLeads(true);
  } catch (err) {
    addLeadStatus.textContent = err.message;
  }
});

/* ---------- CSV Import ---------- */
const csvFileInput = document.querySelector("#csv-file");
const csvText = document.querySelector("#csv-text");
const csvPreviewBtn = document.querySelector("#csv-preview-btn");
const csvCommitBtn = document.querySelector("#csv-commit-btn");
const csvStatus = document.querySelector("#csv-status");
const csvPreviewResults = document.querySelector("#csv-preview-results");

csvFileInput.addEventListener("change", async () => {
  const file = csvFileInput.files?.[0];
  if (!file) return;
  csvText.value = await file.text();
  csvCommitBtn.disabled = true;
});

csvText.addEventListener("input", () => { csvCommitBtn.disabled = true; });

function renderCsvPreview(data) {
  csvPreviewResults.replaceChildren();
  const summary = document.createElement("p");
  summary.textContent = `Total: ${data.total} · Valid: ${data.valid} · Duplicates: ${data.duplicates} · Invalid: ${data.invalid} · Suppressed: ${data.suppressed}`;
  csvPreviewResults.append(summary);
  if (!data.rows?.length) return;

  const table = document.createElement("table");
  table.className = "csv-table";
  const thead = document.createElement("thead");
  const hr = document.createElement("tr");
  for (const h of ["Row", "Business", "Outcome", "Score", "Notes"]) {
    const th = document.createElement("th");
    th.textContent = h;
    hr.append(th);
  }
  thead.append(hr);
  table.append(thead);

  const tbody = document.createElement("tbody");
  for (const r of data.rows) {
    const tr = document.createElement("tr");
    for (const val of [r.row, r.business_name || "—", r.outcome, r.score ?? "—", r.reason || r.status || ""]) {
      const td = document.createElement("td");
      td.textContent = String(val);
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  csvPreviewResults.append(table);
}

csvPreviewBtn.addEventListener("click", async () => {
  csvStatus.textContent = "Previewing…";
  csvCommitBtn.disabled = true;
  try {
    const data = await api(crmImportEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ csv: csvText.value, dryRun: true })
    });
    renderCsvPreview(data);
    csvStatus.textContent = data.valid ? "Ready to import." : "No valid new rows.";
    csvCommitBtn.disabled = data.valid === 0;
  } catch (err) {
    csvStatus.textContent = err.message;
  }
});

csvCommitBtn.addEventListener("click", async () => {
  csvStatus.textContent = "Importing…";
  csvCommitBtn.disabled = true;
  try {
    const data = await api(crmImportEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ csv: csvText.value, dryRun: false })
    });
    csvStatus.textContent = `Imported ${data.inserted} lead(s).`;
    await loadCrmLeads();
  } catch (err) {
    csvStatus.textContent = err.message;
  }
});

/* ---------- Suppressions ---------- */
const suppList = document.querySelector("#suppressions-list");
const suppFeedback = document.querySelector("#suppression-feedback");
const suppForm = document.querySelector("#add-suppression-form");
const suppFormStatus = document.querySelector("#suppression-form-status");

async function loadSuppressions() {
  suppFeedback.textContent = "Loading suppressions…";
  try {
    const data = await api(suppressionsEndpoint);
    suppressionsLoaded = true;
    suppList.replaceChildren();
    suppFeedback.textContent = data.suppressions.length ? `${data.suppressions.length} suppressed contact(s)` : "No suppressions recorded.";
    for (const s of data.suppressions) {
      const row = document.createElement("article");
      row.className = "card suppression-row";
      const info = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = `${s.channel}: ${s.normalized_value}`;
      const meta = document.createElement("p");
      meta.className = "crm-reasons";
      meta.textContent = `Reason: ${s.reason}${s.notes ? " · " + s.notes : ""}`;
      info.append(title, meta);
      const del = document.createElement("button");
      del.type = "button";
      del.className = "button secondary";
      del.textContent = "Remove";
      del.addEventListener("click", async () => {
        await api(`${suppressionsEndpoint}/${s.id}`, { method: "DELETE" });
        await loadSuppressions();
      });
      row.append(info, del);
      suppList.append(row);
    }
  } catch (err) {
    suppFeedback.textContent = `Could not load suppressions: ${err.message}`;
  }
}

suppForm.addEventListener("submit", async event => {
  event.preventDefault();
  suppFormStatus.textContent = "Saving…";
  try {
    const payload = Object.fromEntries(new FormData(suppForm));
    await api(suppressionsEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });
    suppForm.reset();
    suppFormStatus.textContent = "Suppression added.";
    crmLoaded = false;
    await loadSuppressions();
  } catch (err) {
    suppFormStatus.textContent = err.message;
  }
});

/* ---------- Automation & Notifications ---------- */
const autoForm = document.querySelector("#automation-settings-form");
const autoStatus = document.querySelector("#automation-status");
const autoRunBtn = document.querySelector("#auto-run-btn");
const autoTestNotifyBtn = document.querySelector("#auto-test-notify-btn");
const notificationsList = document.querySelector("#notifications-list");
const actionsList = document.querySelector("#actions-list");

async function loadAutomation() {
  autoStatus.textContent = "Loading…";
  try {
    const data = await api(automationEndpoint);
    automationLoaded = true;
    const st = data.state || {};
    document.getElementById("auto-mode-val").textContent = st.mode || "dry_run";
    document.getElementById("auto-cap-val").textContent = `${st.daily_used || 0}/${st.daily_cap || 10}`;
    document.getElementById("auto-last-status").textContent = st.last_run_status || "idle";
    document.getElementById("auto-last-at").textContent = st.last_run_at ? st.last_run_at.slice(0, 19).replace("T", " ") : "never";
    autoForm.elements.mode.value = st.mode || "dry_run";
    autoForm.elements.daily_cap.value = st.daily_cap || "10";
    if (autoForm.elements.owner_notifications_enabled) {
      autoForm.elements.owner_notifications_enabled.checked = st.owner_notifications_enabled !== "false";
    }

    notificationsList.replaceChildren();
    for (const n of data.notifications || []) {
      const row = document.createElement("article");
      row.className = "card suppression-row";
      const text = document.createElement("span");
      text.textContent = `[${n.status}/${n.channel}] ${n.summary} (attempts: ${n.attempts})`;
      row.append(text);
      notificationsList.append(row);
    }
    if (!data.notifications?.length) notificationsList.textContent = "No notifications recorded.";

    actionsList.replaceChildren();
    for (const a of data.actions || []) {
      const row = document.createElement("article");
      row.className = "card suppression-row";
      const text = document.createElement("span");
      text.textContent = `[${a.status}/${a.mode}] ${a.action_type} (${a.target_ref}): ${a.details}`;
      row.append(text);
      actionsList.append(row);
    }
    if (!data.actions?.length) actionsList.textContent = "No automation actions recorded.";
    autoStatus.textContent = "";
  } catch (err) {
    autoStatus.textContent = err.message;
  }
}

autoForm.addEventListener("submit", async event => {
  event.preventDefault();
  autoStatus.textContent = "Saving…";
  try {
    await api(automationEndpoint, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mode: autoForm.elements.mode.value,
        daily_cap: Number(autoForm.elements.daily_cap.value),
        owner_notifications_enabled: Boolean(autoForm.elements.owner_notifications_enabled?.checked)
      })
    });
    autoStatus.textContent = "Settings saved.";
    await loadAutomation();
  } catch (err) {
    autoStatus.textContent = err.message;
  }
});

autoRunBtn.addEventListener("click", async () => {
  autoStatus.textContent = "Running dry-run batch…";
  try {
    const res = await api(`${automationEndpoint}/run`, { method: "POST" });
    autoStatus.textContent = `Batch: ${res.status}, processed: ${res.processed}`;
    await loadAutomation();
  } catch (err) {
    autoStatus.textContent = err.message;
  }
});

autoTestNotifyBtn.addEventListener("click", async () => {
  autoStatus.textContent = "Sending test notification…";
  try {
    const res = await api("/api/admin/notifications/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event_type: "inquiry_created", label: "Dashboard synthetic test" })
    });
    autoStatus.textContent = `Notification: ${res.status} (${res.channel || "none"})`;
    await loadAutomation();
  } catch (err) {
    autoStatus.textContent = err.message;
  }
});
