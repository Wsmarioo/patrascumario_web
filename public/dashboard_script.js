const endpoint = "/api/admin/inquiries";
const crmLeadsEndpoint = "/api/admin/leads";
const crmImportEndpoint = "/api/admin/leads/import";
const suppressionsEndpoint = "/api/admin/suppressions";
const automationEndpoint = "/api/admin/automation";
const messagesEndpoint = "/api/admin/messages";
const discoveryEndpoint = "/api/admin/discovery";
const enrichmentEndpoint = "/api/admin/enrichment";

const statuses = ["New", "Replied", "Preview Sent", "Won", "Archived"];
const crmStatuses = ["Discovered", "Verified", "Qualified", "Contacted", "In Discussion", "Converted", "Rejected", "Cold", "Opted Out"];

const template = document.querySelector("#lead-template");
const container = document.querySelector("#inquiries");
const filters = document.querySelector("#filters");
const search = document.querySelector("#search");
const feedback = document.querySelector("#admin-feedback");
// Keep only unfinished inquiry forms in memory until saved or the page closes.
const editingCards = new Map();
let leads = [];
let filter = "All";

async function api(url, options) {
  const response = await fetch(url, options);
  // An expired Access session can return a sign-in page with HTTP 200.
  const data = await response.json().catch(() => null);
  if (!data || typeof data !== "object") throw new Error("Unexpected dashboard response");
  if (!response.ok) throw Object.assign(new Error(data.error || "Request failed"), { status: response.status });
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
  conversations: document.querySelector("#tab-conversations"),
  discovery: document.querySelector("#tab-discovery"),
  suppressions: document.querySelector("#tab-suppressions"),
  automation: document.querySelector("#tab-automation")
};
let crmLoaded = false;
let conversationsLoaded = false;
let discoveryLoaded = false;
let suppressionsLoaded = false;
let automationLoaded = false;

for (const btn of tabButtons) {
  btn.addEventListener("click", () => {
    const target = btn.dataset.tab;
    for (const b of tabButtons) b.setAttribute("aria-pressed", String(b === btn));
    for (const [name, panel] of Object.entries(tabPanels)) panel.hidden = name !== target;
    if (target === "leads" && !crmLoaded) loadCrmLeads();
    if (target === "conversations" && !conversationsLoaded) loadConversations();
    if (target === "discovery" && !discoveryLoaded) loadDiscoveryAndEnrichment();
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
    container.replaceChildren(); leads=data.inquiries;
    for(const lead of leads) renderLead(lead);
    for(const [id,value] of Object.entries(data.counts)) document.getElementById(id).textContent=value;
    feedback.textContent=leads.length+" shown of "+data.total;
  } catch { feedback.textContent="Could not load inquiries."; }
}

function renderLead(lead) {
  if (editingCards.has(lead.id)) {
    container.append(editingCards.get(lead.id));
    return;
  }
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
  form.addEventListener("input", () => {
    const changed = notes.value !== (lead.admin_notes || "") || status.value !== lead.status;
    if (changed) editingCards.set(lead.id, card);
    else editingCards.delete(lead.id);
    localFeedback.textContent = changed ? "Unsaved changes" : "";
  });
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
    editingCards.set(lead.id, card);
    localFeedback.textContent = "Saving…";
    try {
      const result = await api(endpoint + "/" + lead.id, {
        method, headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...body, previous: { status: lead.status, admin_notes: lead.admin_notes ?? "" }
        })
      });
      if (result.success !== true) throw new Error("Inquiry change unconfirmed");
      editingCards.delete(lead.id);
      if (body) {
        Object.assign(lead, body, { admin_notes: body.admin_notes.trim() });
        status.value = lead.status;
        localFeedback.textContent = "Saved";
      } else {
        leads = leads.filter(item => item.id !== lead.id);
        card.remove();
      }
      await loadInquiries();
    } catch (err) {
      localFeedback.textContent = err.status === 409
        ? "This inquiry changed or was removed. Copy unsaved notes before reloading to compare changes."
        : "We could not confirm the change. Check your session in another tab before retrying.";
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
// Keep only unsaved note text across list refreshes. Always render fresh approval fields.
const leadNoteDrafts = new Map();
let crmCounts = { total: 0, qualified: 0, eligible: 0, contacted: 0, converted: 0 };

function updateCrmSummary() {
  document.getElementById("crm-total").textContent = crmCounts.total;
  document.getElementById("crm-qualified").textContent = crmCounts.qualified;
  document.getElementById("crm-eligible").textContent = crmCounts.eligible;
  document.getElementById("crm-contacted").textContent = crmCounts.contacted;
  document.getElementById("crm-converted").textContent = crmCounts.converted;
}

// Treat a mobile pattern as a draft destination, never as proof of WhatsApp or consent.
function classifyPhone(lead) {
  const raw = String(lead.contact_value || "").trim();
  if (!/^\+?[\d\s().-]+$/.test(raw) || ["Email", "Facebook"].includes(lead.contact_method))
    return { kind: "missing" };
  let digits = raw.replace(/\D/g, "").replace(/^00/, "");
  if (digits.length < 10 || digits.length > 15) return { kind: "missing" };
  if (/^07\d{9}$/.test(digits)) digits = "44" + digits.slice(1);
  if (/^07\d{8}$/.test(digits) && /^(RO|Romania|România)$/i.test(lead.country)) digits = "40" + digits.slice(1);
  const mobile = /^(447\d{9}|407\d{8}|3538[35679]\d{7}|33[67]\d{8}|346\d{8})$/.test(digits);
  return { digits, kind: mobile ? "mobile" : "landline" };
}

function queueStageInfo(lead) {
  if (["In Discussion", "Replied", "Preview Sent"].includes(lead.status)) {
    return { rank: 0, key: "warm", label: "Warm reply" };
  }
  if (lead.status === "Contacted") {
    return { rank: 1, key: "followup", label: "Follow-up" };
  }
  return { rank: 2, key: "opener", label: "New opener" };
}

const queuePresets = {
  queued: lead => Boolean(String(lead.custom_draft || "").trim()) &&
    classifyPhone(lead).kind === "mobile" &&
    !/not working/i.test(lead.notes) &&
    lead.status !== "Opted Out" &&
    lead.eligibility_basis !== "suppressed",
  ready: lead => lead.status === "Discovered" && classifyPhone(lead).kind === "mobile" &&
    ["none", "social_only", "broken"].includes(lead.website_condition) && !/not working/i.test(lead.notes),
  contacted: lead => lead.status === "Contacted",
  // The current CRM stores active replies under In Discussion.
  discussion: lead => ["In Discussion", "Replied", "Preview Sent"].includes(lead.status),
  landline: lead => lead.status === "Discovered" && classifyPhone(lead).kind === "landline",
  all: () => true
};
const queueButtons = document.querySelectorAll("#queue-presets button");
const crmCity = document.querySelector("#crm-city");
const queueFields = [crmFilterStatus, crmFilterNiche, crmFilterEligible, crmCity, crmSearch];
const filterToggle = document.querySelector("#toggle-filters");
filterToggle.onclick = () => {
  filterToggle.setAttribute("aria-expanded", String(filterToggle.getAttribute("aria-expanded") !== "true"));
};
let activePreset;
let queueRows = [];
let loadSequence = 0;

// Apply the same filters to every count before slicing the selected page.
function showQueue(reset = false) {
  if (!crmLoaded) return;
  const active = queueFields.filter(field => field.value.trim()).length;
  document.querySelector("#active-filters").textContent = active ? `(${active})` : "";
  const q = crmSearch.value.trim().toLowerCase();
  const rows = queueRows.filter(row =>
    (!crmFilterStatus.value || row.status === crmFilterStatus.value) &&
    (!crmFilterNiche.value || row.niche === crmFilterNiche.value) &&
    (!crmCity.value || row.city === crmCity.value) &&
    (!crmFilterEligible.value || String(row.outreach_eligible) === crmFilterEligible.value) &&
    [row.business_name, row.city, row.contact_value, row.notes].some(v => (v || "").toLowerCase().includes(q)));
  activePreset ??= rows.some(queuePresets.queued) ? "queued" : rows.some(queuePresets.ready) ? "ready" : "all";
  for (const button of queueButtons) {
    button.setAttribute("aria-pressed", String(button.value === activePreset));
    button.querySelector("b").textContent = rows.filter(queuePresets[button.value]).length;
  }
  const matches = rows.filter(queuePresets[activePreset]);
  if (activePreset === "queued") {
    matches.sort((a, b) =>
      queueStageInfo(a).rank - queueStageInfo(b).rank ||
      (b.reviews_count || 0) - (a.reviews_count || 0) ||
      a.id - b.id
    );
  }
  const page = crmPages.start(reset);
  if (!crmPages.accept(page, matches.length)) return;
  crmLeads = matches.slice(page.offset, page.offset + pageSize);
  renderCrmLeads(matches.length, page.offset);
}
for (const button of queueButtons) button.onclick = () => {
  activePreset = button.value;
  showQueue(true);
};

document.querySelector("#clear-queue").onclick = () => {
  for (const field of queueFields) field.value = "";
  activePreset = "all";
  showQueue(true);
  crmSearch.focus();
};

// Store only edited drafts for the current page session, keyed by recipient and lead.
const waDrafts = new Map();
const openedWaLeads = new Set();
const pendingActions = new Set();
function messagesFor(lead) {
  const niche = ["auto_moto", "clinic_gym"].includes(lead.niche) ? lead.niche : "barber";
  const romanian = /^(RO|Romania|România)$/i.test(lead.country?.trim());
  const demo = "https://web-studio-demos.bypatrascumario.workers.dev/" + niche + "_v1/?lang=" + (romanian ? "ro" : "en");
  const shop = lead.business_name + (lead.city ? " in " + lead.city : "");
  const reviews = lead.reviews_count == null ? "" : ` I noticed your ${lead.reviews_count} Google reviews.`;
  return {
    custom: String(lead.custom_draft || "").trim(),
    greenfield: romanian
      ? `Bună ziua, sunt Mario. Am găsit ${lead.business_name} pe Google. V-ar interesa un exemplu de site cu tarife, adresă și contact prin WhatsApp?`
      : `Hi, Mario here. I came across ${shop}.${reviews} Would you like to see a one-page site for your business with prices, directions and a WhatsApp button?`,
    followup: romanian
      ? `Bună ziua, revin scurt în cazul în care mesajul anterior s-a pierdut — vă pot trimite exemplul de site oricând aveți un minut liber.`
      : `Hey, just bumping this in case it got buried in the weekend rush—happy to send over that quick demo link whenever you have a spare minute.`,
    booksy: `Hi, Mario here. I found ${shop}. I build one-page sites that show your cuts, prices and directions, then link straight to your Booksy or Fresha page. Can I send you an example?`,
    demo: romanian
      ? `Iată exemplul despre care am discutat. ${demo}\nÎl pot adapta cu fotografiile și serviciile dumneavoastră. Ce părere aveți?`
      : `Here’s the example I mentioned. ${demo}\nI’d adapt it to your photos, services and booking link. What do you think?`,
    price: "It’s a flat £320 one-time fee, including two rounds of revisions. The deposit is 30% (£96), with the remaining 70% (£224) due when the site goes live."
  };
}

let toastTimer;
function queueToast(message) {
  const toast = document.querySelector("#queue-toast");
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3200);
}

function bindOutreach(card, lead) {
  const find = sel => card.querySelector(sel);
  const { kind, digits } = classifyPhone(lead);
  const phone = find(".queue-phone");
  phone.dataset.kind = kind;
  phone.textContent = { mobile: "WA", landline: "Landline", missing: "No phone" }[kind];
  find(".queue-site").textContent = lead.website_condition || "unknown";
  find(".queue-rating").textContent = `${lead.rating ?? "—"} ★ (${lead.reviews_count ?? "—"})`;
  find(".queue-status").textContent = lead.status;

  const select = find(".queue-template");
  const editor = find(".queue-message");
  const snippet = find(".queue-snippet");
  const stageBadge = find(".queue-stage");
  const link = find(".queue-wa");
  const toggle = find(".queue-preview");
  const templates = messagesFor(lead);
  const hasCustom = Boolean(templates.custom);
  const isFollowup = ["Contacted", "In Discussion", "Replied", "Preview Sent"].includes(lead.status);
  if (stageBadge && hasCustom) {
    const stage = queueStageInfo(lead);
    stageBadge.dataset.stage = stage.key;
    stageBadge.textContent = stage.label;
    stageBadge.hidden = false;
  }
  const customOpt = select.querySelector('option[value="custom"]');
  if (customOpt) customOpt.hidden = !hasCustom;
  const key = lead.id + ":" + digits;
  const defaultTemplate = hasCustom ? "custom" : (lead.status === "Contacted" ? "followup" : "greenfield");
  const draft = waDrafts.get(key) || { template: defaultTemplate, edits: {} };
  if (draft.template === "custom" && !hasCustom) draft.template = defaultTemplate;
  const blocked = lead.status === "Opted Out" || lead.eligibility_basis === "suppressed";
  function syncSnippet() {
    if (!snippet) return;
    snippet.textContent = editor.value;
    snippet.hidden = !hasCustom || !editor.hidden;
  }
  function updateLink() {
    const enabled = kind === "mobile" && !/not working/i.test(lead.notes) && !blocked && !card.dataset.invalidated && editor.value.trim();
    link.setAttribute("aria-disabled", String(!enabled));
    link.title = enabled ? "Review draft in WhatsApp" : blocked ? "Contact blocked" :
      kind !== "mobile" ? "No recognised mobile" : /not working/i.test(lead.notes) ? "Number marked bad" : "Empty message";
    if (enabled) link.href = "https://wa.me/" + digits + "?text=" + encodeURIComponent(editor.value).replaceAll("'", "%27");
    else link.removeAttribute("href");
    syncSnippet();
  }
  function fillDraft() {
    editor.value = draft.edits[select.value] ?? templates[select.value];
    updateLink();
  }
  select.value = draft.template;
  select.onchange = () => {
    draft.template = select.value;
    waDrafts.set(key, draft);
    fillDraft();
  };
  editor.oninput = () => {
    draft.edits[select.value] = editor.value;
    waDrafts.set(key, draft);
    updateLink();
  };
  toggle.onclick = () => {
    editor.hidden = !editor.hidden;
    toggle.setAttribute("aria-expanded", String(!editor.hidden));
    toggle.textContent = editor.hidden ? "Edit" : "Close";
    syncSnippet();
    if (!editor.hidden) editor.focus();
  };
  fillDraft();

  // Patch only the intended fields. Avoid truncating notes or overwriting another edit.
  const contacted = find(".queue-contact");
  const bad = find(".queue-bad");
  if (hasCustom) {
    contacted.textContent = isFollowup ? "Mark Follow-up Sent" : "Mark Sent";
  }
  if (openedWaLeads.has(lead.id)) {
    card.classList.add("is-opened");
    contacted.classList.add("is-opened");
  }
  link.onclick = () => {
    if (!link.hasAttribute("href")) return;
    openedWaLeads.add(lead.id);
    card.classList.add("is-opened");
    contacted.classList.add("is-opened");
  };
  function syncButtons() {
    const busy = pendingActions.has(lead.id) || !!card.dataset.invalidated;
    contacted.disabled = busy || blocked || (!hasCustom && lead.status === "Contacted");
    bad.disabled = busy || !digits || /not working/i.test(lead.notes);
  }
  syncButtons();
  contacted.onclick = () => record(true);
  bad.onclick = () => record(false);
  async function record(sent) {
    if (pendingActions.has(lead.id) || card.dataset.invalidated || find('[type="submit"]').disabled) return;
    if (leadNoteDrafts.has(lead.id)) return queueToast("Save or reconcile your note first.");
    const date = new Date().toISOString().slice(0, 10);
    const entry = sent
      ? (hasCustom && isFollowup ? "WA follow-up sent " + date : "WA opener sent " + date)
      : "WA number not working (" + date + ")";
    const notes = lead.notes ? lead.notes + " | " + entry : entry;
    if (notes.length > 2000) return queueToast("Shorten the note first. The limit is 2,000 characters.");
    pendingActions.add(lead.id);
    syncButtons();
    const form = find("form");
    for (const field of form.elements) field.disabled = true;
    try {
      const patch = { version: lead.version, notes };
      if (sent) {
        if (!isFollowup) patch.status = "Contacted";
        if (hasCustom) patch.mark_draft_sent = true;
      } else if (hasCustom) {
        patch.dismiss_draft = true;
      }
      const { lead: saved } = await api(crmLeadsEndpoint + "/" + lead.id, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch)
      });
      if (saved?.id !== lead.id || !Number.isSafeInteger(saved.version) || saved.version <= lead.version) throw new Error("Unconfirmed lead update");
      openedWaLeads.delete(lead.id);
      if (saved.status === "Opted Out" || (lead.outreach_eligible && !saved.outreach_eligible)) {
        notifyApprovalChange();
        await loadCrmLeads();
      } else if (crmLoaded && queueRows.includes(lead)) {
        crmCounts.contacted += Number(saved.status === "Contacted") - Number(lead.status === "Contacted");
        crmCounts.converted += Number(saved.status === "Converted") - Number(lead.status === "Converted");
        Object.assign(lead, saved);
      } else if (crmLoaded) await loadCrmLeads();
      queueToast(lead.business_name + " · " + (sent ? (hasCustom && isFollowup ? "Follow-up logged" : saved.status) : "Bad number recorded"));
    } catch (err) {
      if ([404,409].includes(err.status) || unconfirmedWrite(err)) invalidateApprovals();
      queueToast(err.message);
    } finally {
      pendingActions.delete(lead.id);
      if (crmLoaded) showQueue();
    }
  }
}

function renderCrmLeads(totalFiltered = crmLeads.length, offset = 0) {
  crmContainer.replaceChildren();
  crmFeedback.textContent = crmLeads.length
    ? `Showing ${offset + 1}–${offset + crmLeads.length} of ${totalFiltered} matching leads`
    : "No matches. Clear filters or choose another queue.";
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
    const notes = form.elements.notes;
    const rowStatus = find(".row-status");
    const draft = leadNoteDrafts.get(lead.id);
    notes.value = lead.notes || "";
    if (draft && draft.text === notes.value) {
      leadNoteDrafts.delete(lead.id);
    } else if (draft && draft.version === lead.version) {
      notes.value = draft.text;
      rowStatus.textContent = "Unsaved note";
    } else if (draft) {
      rowStatus.textContent = "Lead changed. Compare before editing. Unsaved note: " + draft.text;
    }
    notes.addEventListener("input", () => {
      const changed = notes.value !== (lead.notes || "");
      if (changed) leadNoteDrafts.set(lead.id, { version: lead.version, text: notes.value });
      else leadNoteDrafts.delete(lead.id);
      rowStatus.textContent = changed ? "Unsaved note" : "";
    });

    form.addEventListener("submit", async event => {
      event.preventDefault();
      const controls = [...form.elements];
      if (controls.some(control => control.disabled) || pendingActions.has(lead.id)) return;
      controls.forEach(control => { control.disabled = true; });
      const withdrawing = statusSel.value === "Opted Out" ||
        (lead.outreach_eligible && !form.elements.outreach_eligible.checked);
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
        const optedOut = res.lead.status === "Opted Out" && lead.status !== "Opted Out";
        if (optedOut || (lead.outreach_eligible && !res.lead.outreach_eligible)) notifyApprovalChange();
        if (leadNoteDrafts.get(lead.id)?.text === notes.value) leadNoteDrafts.delete(lead.id);
        Object.assign(lead, res.lead);
        rowStatus.textContent = "Saved";
        await loadCrmLeads();
      } catch (err) {
        if (withdrawing && unconfirmedWrite(err)) {
          rowStatus.textContent = approvalWarning(err);
          return;
        }
        if (err.status === 409 || err.status === 404) invalidateApprovals();
        rowStatus.textContent = err.message;
      } finally {
        // Never unlock an invalidated approval after a failed save.
        if (!card.dataset.invalidated) controls.forEach(control => { control.disabled = false; });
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
        await saveSuppression({ channel: lead.contact_method, value: lead.contact_value, reason: "opt_out" });
        await loadCrmLeads();
      } catch (err) {
        rowStatus.textContent = err.message;
      }
    });

    find(".delete").addEventListener("click", async () => {
      if (!confirm("Delete this lead?")) return;
      try {
        await api(`${crmLeadsEndpoint}/${lead.id}`, { method: "DELETE" });
        leadNoteDrafts.delete(lead.id);
        await loadCrmLeads();
      } catch (err) {
        rowStatus.textContent = err.message;
      }
    });

    if (pendingActions.has(lead.id)) {
      for (const field of form.elements) field.disabled = true;
    }
    bindOutreach(card, lead);
    crmContainer.append(card);
  }
}

const crmPages = pager("crm", showQueue);
document.querySelector("#queue-refresh").onclick = () => loadCrmLeads();

// Signal a change only. Never broadcast contact details or approval evidence.
const suppressionUpdates = typeof BroadcastChannel === "function"
  ? new BroadcastChannel("studio-suppressions") : null;

function invalidateApprovals() {
  crmLoaded = false;
  suppressionsLoaded = false;
  loadSequence++; // Discard any lead response requested before invalidation.
  document.getElementById("crm-eligible").textContent = "—";
  crmFeedback.textContent = "Approvals need review. Copy any unsaved notes, then reopen Leads before contacting anyone.";
  for (const card of crmContainer.children) {
    card.dataset.invalidated = "true";
    card.querySelector(".queue-wa").removeAttribute("href");
    card.querySelector(".queue-wa").setAttribute("aria-disabled", "true");
    for (const button of card.querySelectorAll(".queue-contact, .queue-bad")) button.disabled = true;
    card.querySelector(".crm-elig").textContent = "Recheck before contact";
    const approval = card.querySelector("[name=outreach_eligible]");
    approval.checked = false;
    approval.disabled = true;
    card.querySelector('button[type="submit"]').disabled = true;
  }
}

suppressionUpdates?.addEventListener("message", invalidateApprovals);

function notifyApprovalChange() {
  invalidateApprovals();
  suppressionUpdates?.postMessage("refresh");
}

// A lost response can follow a committed write. Never infer permission from it.
function unconfirmedWrite(err) {
  return !err.status || err.status >= 500;
}

function approvalWarning(err) {
  notifyApprovalChange();
  return `Save unconfirmed. Recheck before contact. ${err.message}`;
}

async function saveSuppression(payload) {
  try {
    const result = await api(suppressionsEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (result.success !== true) throw new Error("Missing suppression confirmation");
  } catch (err) {
    if (unconfirmedWrite(err)) throw new Error(approvalWarning(err));
    throw err;
  }
  notifyApprovalChange();
}

// Read all CRM pages once per refresh so presets include matches beyond page one.
async function loadCrmLeads(reset = false) {
  const request = ++loadSequence;
  crmFeedback.textContent = "Loading leads…";
  try {
    const rows = new Map();
    let offset = 0;
    let data;
    do {
      data = await api(crmLeadsEndpoint + "?limit=200&offset=" + offset);
      if (request !== loadSequence) return;
      for (const row of data.leads) rows.set(row.id, row);
      offset += data.leads.length;
    } while (data.leads.length && offset < data.total);
    queueRows = [...rows.values()];
    crmCounts = data.counts || crmCounts;
    const city = crmCity.value;
    crmCity.replaceChildren(new Option("All cities", ""));
    const cities = new Set(queueRows.map(row => row.city).filter(Boolean));
    for (const value of [...cities].sort()) crmCity.add(new Option(value, value));
    if (cities.has(city)) crmCity.value = city;
    crmLoaded = true;
    showQueue(reset);
  } catch (err) {
    if (request === loadSequence) crmFeedback.textContent = "Could not load leads. " + err.message;
  }
}

for (const el of [crmFilterStatus, crmFilterNiche, crmFilterEligible, crmCity]) {
  el.addEventListener("change", () => showQueue(true));
}
crmSearch.addEventListener("input", () => showQueue(true));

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

let csvRevision = 0;
let reviewedCsv = null;

function invalidateCsvPreview() {
  csvRevision++;
  reviewedCsv = null;
  csvCommitBtn.disabled = true;
  csvPreviewResults.replaceChildren();
  csvStatus.textContent = "";
}

csvFileInput.addEventListener("change", async () => {
  const file = csvFileInput.files?.[0];
  if (!file) return;
  invalidateCsvPreview();
  const revision = csvRevision;
  csvText.value = "";
  csvPreviewBtn.disabled = true;
  csvStatus.textContent = "Reading CSV…";
  try {
    const content = await file.text();
    if (revision !== csvRevision) return;
    csvText.value = content;
    csvStatus.textContent = "";
  } catch {
    if (revision !== csvRevision) return;
    csvFileInput.value = "";
    csvStatus.textContent = "Could not read the CSV file.";
  } finally {
    if (revision === csvRevision) csvPreviewBtn.disabled = false;
  }
});

csvText.addEventListener("input", () => {
  invalidateCsvPreview();
  csvPreviewBtn.disabled = false;
  csvFileInput.value = "";
});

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
    const details = r.status && r.reason && r.reason !== r.status
      ? `${r.status} · ${r.reason}` : r.reason || r.status || "";
    for (const val of [r.row, r.business_name || "—", r.outcome, r.score ?? "—", details]) {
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
  invalidateCsvPreview();
  const revision = csvRevision;
  const csv = csvText.value;
  csvStatus.textContent = "Previewing…";
  try {
    const data = await api(crmImportEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ csv, dryRun: true })
    });
    if (revision !== csvRevision || csv !== csvText.value) return;
    renderCsvPreview(data);
    csvStatus.textContent = data.valid ? "Ready to import." : "No valid new rows.";
    if (data.valid > 0) {
      reviewedCsv = csv;
      csvCommitBtn.disabled = false;
    }
  } catch (err) {
    if (revision === csvRevision) csvStatus.textContent = err.message;
  }
});

csvCommitBtn.addEventListener("click", async () => {
  if (reviewedCsv !== csvText.value) return invalidateCsvPreview();
  const csv = reviewedCsv;
  reviewedCsv = null;
  csvFileInput.disabled = csvText.disabled = csvPreviewBtn.disabled = true;
  // Suppressions and duplicates can change after preview. Discard the old results.
  csvPreviewResults.replaceChildren();
  csvStatus.textContent = "Importing…";
  csvCommitBtn.disabled = true;
  try {
    const data = await api(crmImportEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ csv, dryRun: false })
    });
    renderCsvPreview(data);
    csvStatus.textContent = `Imported ${data.inserted} lead(s).`;
    await loadCrmLeads();
  } catch (err) {
    csvStatus.textContent = err.message;
  } finally {
    csvFileInput.disabled = csvText.disabled = csvPreviewBtn.disabled = false;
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
    await saveSuppression(payload);
    suppForm.reset();
    suppFormStatus.textContent = "Suppression added.";
    await loadSuppressions();
  } catch (err) {
    suppFormStatus.textContent = err.message;
  }
});

/* ---------- Conversations & Drafts ---------- */
const messagesList = document.querySelector("#messages-list");
const syncStatesList = document.querySelector("#sync-states-list");
const convFeedback = document.querySelector("#conv-feedback");
const convRefreshBtn = document.querySelector("#conv-refresh-btn");
let convFilter = "all";
let cachedMessages = [];

for (const btn of document.querySelectorAll("[data-conv-filter]")) {
  btn.addEventListener("click", () => {
    convFilter = btn.dataset.convFilter;
    for (const b of document.querySelectorAll("[data-conv-filter]")) {
      b.setAttribute("aria-pressed", String(b === btn));
    }
    renderMessages();
  });
}

function renderMessages() {
  messagesList.replaceChildren();
  const visible = convFilter === "all"
    ? cachedMessages
    : cachedMessages.filter(m => m.direction === convFilter);

  if (!visible.length) {
    messagesList.textContent = "No messages match this filter.";
    return;
  }

  for (const m of visible) {
    const card = document.createElement("article");
    card.className = "card suppression-row";
    const info = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = `[${m.direction}] ${m.subject || "(no subject)"}`;
    const meta = document.createElement("p");
    meta.className = "crm-reasons";
    const leadLabel = m.lead_name ? `Lead: ${m.lead_name}` : `Match: ${m.match_status}`;
    const classLabel = m.classification ? ` · Class: ${m.classification} (${m.classification_source || "n/a"})` : "";
    const draftLabel = m.draft_status ? ` · Draft: ${m.draft_status}` : "";
    meta.textContent = `${leadLabel}${classLabel}${draftLabel} · ${m.sender || m.recipient || ""}`;
    const excerpt = document.createElement("p");
    excerpt.className = "client-notes";
    excerpt.textContent = m.body_excerpt || "";
    info.append(title, meta, excerpt);
    card.append(info);

    if (m.direction === "outbound_draft") {
      const actions = document.createElement("div");
      actions.className = "actions";
      for (const [label, status] of [
        ["Approve manual", "approved_manual"],
        ["Needs review", "needs_review"],
        ["Reject", "rejected"]
      ]) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = status === "approved_manual" ? "button primary" : "button secondary";
        b.textContent = label;
        b.disabled = m.draft_status === status;
        b.addEventListener("click", async () => {
          b.disabled = true;
          try {
            await api(`${messagesEndpoint}/${m.id}`, {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ draft_status: status })
            });
            await loadConversations();
          } catch (err) {
            convFeedback.textContent = err.message;
          }
        });
        actions.append(b);
      }
      card.append(actions);
    }
    messagesList.append(card);
  }
}

async function loadConversations() {
  convFeedback.textContent = "Loading conversations…";
  try {
    const data = await api(messagesEndpoint);
    conversationsLoaded = true;
    cachedMessages = data.messages || [];
    const inboundCount = cachedMessages.filter(m => m.direction === "inbound").length;
    const pendingDrafts = cachedMessages.filter(m => m.direction === "outbound_draft" && ["draft", "needs_review"].includes(m.draft_status)).length;
    document.getElementById("conv-total").textContent = String(cachedMessages.length);
    document.getElementById("conv-inbound").textContent = String(inboundCount);
    document.getElementById("conv-pending-drafts").textContent = String(pendingDrafts);
    document.getElementById("conv-ai-spend").textContent = `$${Number(data.aiSpend?.monthly_cost_usd || 0).toFixed(4)}`;

    renderMessages();

    syncStatesList.replaceChildren();
    for (const s of data.syncStates || []) {
      const row = document.createElement("article");
      row.className = "card suppression-row";
      const txt = document.createElement("span");
      txt.textContent = `${s.mailbox_id}: ${s.sync_status} · cursor=${s.history_cursor || "none"} · last=${s.last_sync_at || "never"}${s.last_error ? " · error: " + s.last_error : ""}`;
      row.append(txt);
      syncStatesList.append(row);
    }
    if (!data.syncStates?.length) syncStatesList.textContent = "No mailbox sync state recorded.";
    convFeedback.textContent = `${cachedMessages.length} message(s) loaded.`;
  } catch (err) {
    convFeedback.textContent = `Could not load conversations: ${err.message}`;
  }
}
if (convRefreshBtn) convRefreshBtn.addEventListener("click", loadConversations);

/* ---------- Discovery & Enrichment ---------- */
const enrichmentList = document.querySelector("#enrichment-list");
const discoveryRunsList = document.querySelector("#discovery-runs-list");
const discoveryProvList = document.querySelector("#discovery-provenance-list");
const discFeedback = document.querySelector("#disc-feedback");
const discRefreshBtn = document.querySelector("#disc-refresh-btn");

async function loadDiscoveryAndEnrichment() {
  discFeedback.textContent = "Loading discovery & enrichment…";
  try {
    const [discData, enrichData] = await Promise.all([
      api(discoveryEndpoint),
      api(enrichmentEndpoint)
    ]);
    discoveryLoaded = true;
    const runs = discData.runs || [];
    const prov = discData.provenance || [];
    const enrichRows = enrichData.results || [];
    const enrichSum = enrichData.summary || {};

    document.getElementById("disc-runs-count").textContent = String(runs.length);
    document.getElementById("disc-prov-count").textContent = String(prov.length);
    document.getElementById("enrich-pending-count").textContent = String(enrichSum.pending || 0);
    document.getElementById("enrich-total-count").textContent = String(enrichSum.total || 0);

    enrichmentList.replaceChildren();
    for (const r of enrichRows) {
      const card = document.createElement("article");
      card.className = "card suppression-row";
      const info = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = `${r.business_name} [${r.review_status}]`;
      const meta = document.createElement("p");
      meta.className = "crm-reasons";
      const contactDesc = r.discovered_method ? `Found ${r.discovered_method}: ${r.discovered_value}` : "No new contact found";
      meta.textContent = `Site: ${r.website_condition} (HTTP ${r.http_status ?? "n/a"}, ${r.reason}) · ${contactDesc}`;
      info.append(title, meta);
      if (r.final_url) {
        const link = document.createElement("a");
        link.textContent = r.final_url;
        setLink(link, r.final_url);
        info.append(link);
      }
      card.append(info);

      if (r.review_status === "pending") {
        const actions = document.createElement("div");
        actions.className = "actions";
        const acceptBtn = document.createElement("button");
        acceptBtn.type = "button";
        acceptBtn.className = "button primary";
        acceptBtn.textContent = r.discovered_method ? "Accept contact" : "Confirm finding";
        acceptBtn.addEventListener("click", async () => {
          acceptBtn.disabled = true;
          try {
            await api(`${enrichmentEndpoint}/${r.id}`, {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ review_status: "accepted" })
            });
            crmLoaded = false;
            await loadDiscoveryAndEnrichment();
          } catch (err) {
            discFeedback.textContent = err.message;
            acceptBtn.disabled = false;
          }
        });
        const dismissBtn = document.createElement("button");
        dismissBtn.type = "button";
        dismissBtn.className = "button secondary";
        dismissBtn.textContent = "Dismiss";
        dismissBtn.addEventListener("click", async () => {
          dismissBtn.disabled = true;
          try {
            await api(`${enrichmentEndpoint}/${r.id}`, {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ review_status: "dismissed" })
            });
            await loadDiscoveryAndEnrichment();
          } catch (err) {
            discFeedback.textContent = err.message;
            dismissBtn.disabled = false;
          }
        });
        actions.append(acceptBtn, dismissBtn);
        card.append(actions);
      }
      enrichmentList.append(card);
    }
    if (!enrichRows.length) enrichmentList.textContent = "No enrichment results recorded yet.";

    discoveryRunsList.replaceChildren();
    for (const run of runs) {
      const row = document.createElement("article");
      row.className = "card suppression-row";
      const txt = document.createElement("span");
      txt.textContent = `[${run.status}] ${run.source_name}: fetched=${run.fetched_count}, qualified=${run.qualified_count}, imported=${run.imported_count}, dup=${run.duplicate_count}, excluded=${run.excluded_count}`;
      row.append(txt);
      discoveryRunsList.append(row);
    }
    if (!runs.length) discoveryRunsList.textContent = "No discovery runs recorded.";

    discoveryProvList.replaceChildren();
    for (const p of prov) {
      const row = document.createElement("article");
      row.className = "card suppression-row";
      const info = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = `${p.business_name || "Lead #" + p.lead_id} (${p.source_name})`;
      const meta = document.createElement("p");
      meta.className = "crm-reasons";
      meta.textContent = `Record: ${p.source_record_id || "n/a"} · Use: ${p.permitted_use} · Eligible: ${p.outreach_eligible ? "yes" : "no"}`;
      info.append(title, meta);
      if (p.evidence_url) {
        const link = document.createElement("a");
        link.textContent = "Evidence ↗";
        setLink(link, p.evidence_url);
        info.append(link);
      }
      row.append(info);
      discoveryProvList.append(row);
    }
    if (!prov.length) discoveryProvList.textContent = "No provenance records.";
    discFeedback.textContent = `Loaded ${enrichRows.length} enrichment result(s) and ${runs.length} discovery run(s).`;
  } catch (err) {
    discFeedback.textContent = `Could not load discovery & enrichment: ${err.message}`;
  }
}
if (discRefreshBtn) discRefreshBtn.addEventListener("click", loadDiscoveryAndEnrichment);

/* ---------- Automation & Notifications ---------- */
const autoForm = document.querySelector("#automation-settings-form");
const autoStatus = document.querySelector("#automation-status");
const autoRunBtn = document.querySelector("#auto-run-btn");
const autoTestNotifyBtn = document.querySelector("#auto-test-notify-btn");
const notificationsList = document.querySelector("#notifications-list");
const actionsList = document.querySelector("#actions-list");
const alertsList = document.querySelector("#operational-alerts-list");
const autoAiLogsList = document.querySelector("#auto-ai-logs-list");

async function loadAutomation() {
  autoStatus.textContent = "Loading…";
  try {
    const data = await api(automationEndpoint);
    automationLoaded = true;
    const st = data.state || {};
    const aiMonthly = data.aiUsage?.monthly || { calls: 0, cost_usd: 0, budget_usd: Number(st.ai_monthly_budget_usd || 5) };
    document.getElementById("auto-mode-val").textContent = st.mode || "dry_run";
    document.getElementById("auto-cap-val").textContent = `${st.daily_used || 0}/${st.daily_cap || 10}`;
    document.getElementById("auto-last-status").textContent = st.last_run_status || "idle";
    document.getElementById("auto-last-at").textContent = st.last_run_at ? st.last_run_at.slice(0, 19).replace("T", " ") : "never";
    document.getElementById("auto-worker-status").textContent = st.automation_worker_last_status || "idle";
    document.getElementById("auto-worker-at").textContent = st.automation_worker_last_run_at ? st.automation_worker_last_run_at.slice(0, 19).replace("T", " ") : "never";
    document.getElementById("auto-ai-budget-val").textContent = `$${Number(aiMonthly.cost_usd || 0).toFixed(4)} / $${Number(aiMonthly.budget_usd || 5).toFixed(2)}`;
    document.getElementById("auto-live-send-val").textContent = "DISABLED";

    autoForm.elements.mode.value = st.mode || "dry_run";
    autoForm.elements.daily_cap.value = st.daily_cap || "10";
    if (autoForm.elements.enrichment_daily_limit) autoForm.elements.enrichment_daily_limit.value = st.enrichment_daily_limit || "10";
    if (autoForm.elements.ai_model_id) autoForm.elements.ai_model_id.value = st.ai_model_id || "gemini-2.5-flash";
    if (autoForm.elements.ai_monthly_budget_usd) autoForm.elements.ai_monthly_budget_usd.value = st.ai_monthly_budget_usd || "5.00";
    if (autoForm.elements.owner_notifications_enabled) autoForm.elements.owner_notifications_enabled.checked = st.owner_notifications_enabled === "true";
    if (autoForm.elements.discovery_enabled) autoForm.elements.discovery_enabled.checked = st.discovery_enabled === "true";
    if (autoForm.elements.enrichment_enabled) autoForm.elements.enrichment_enabled.checked = st.enrichment_enabled === "true";
    if (autoForm.elements.gmail_sync_enabled) autoForm.elements.gmail_sync_enabled.checked = st.gmail_sync_enabled === "true";
    if (autoForm.elements.ai_enabled) autoForm.elements.ai_enabled.checked = st.ai_enabled === "true";

    if (alertsList) {
      alertsList.replaceChildren();
      const alerts = data.operationalAlerts || {};
      const items = [];
      if (alerts.pending_drafts > 0) items.push(`Pending draft reviews: ${alerts.pending_drafts}`);
      if (alerts.pending_enrichments > 0) items.push(`Pending enrichment reviews: ${alerts.pending_enrichments}`);
      if (alerts.failed_or_held_notifications > 0) items.push(`Failed/ambiguous/held notifications: ${alerts.failed_or_held_notifications}`);
      for (const se of alerts.sync_errors || []) {
        items.push(`Mailbox ${se.mailbox_id}: ${se.sync_status} (${se.last_error || "check credentials"})`);
      }
      for (const mr of alerts.migration_reviews || []) {
        items.push(`Unresolved migration review (${mr.kind}): ${mr.cnt}`);
      }
      for (const msg of items) {
        const row = document.createElement("article");
        row.className = "card suppression-row";
        row.textContent = msg;
        alertsList.append(row);
      }
      if (!items.length) alertsList.textContent = "No operational alerts or pending actions.";
    }

    if (autoAiLogsList) {
      autoAiLogsList.replaceChildren();
      for (const log of data.aiUsage?.logs || []) {
        const row = document.createElement("article");
        row.className = "card suppression-row";
        row.textContent = `[${log.status}] ${log.task_type} (${log.model_id}): in=${log.input_tokens}, out=${log.output_tokens}, $${Number(log.estimated_cost_usd || 0).toFixed(5)}${log.error_code ? " · " + log.error_code : ""}`;
        autoAiLogsList.append(row);
      }
      if (!data.aiUsage?.logs?.length) autoAiLogsList.textContent = "No AI usage logs recorded.";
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
        enrichment_daily_limit: Number(autoForm.elements.enrichment_daily_limit?.value || 10),
        ai_model_id: autoForm.elements.ai_model_id?.value || "gemini-2.5-flash",
        ai_monthly_budget_usd: Number(autoForm.elements.ai_monthly_budget_usd?.value || 5),
        owner_notifications_enabled: Boolean(autoForm.elements.owner_notifications_enabled?.checked),
        discovery_enabled: Boolean(autoForm.elements.discovery_enabled?.checked),
        enrichment_enabled: Boolean(autoForm.elements.enrichment_enabled?.checked),
        gmail_sync_enabled: Boolean(autoForm.elements.gmail_sync_enabled?.checked),
        ai_enabled: Boolean(autoForm.elements.ai_enabled?.checked)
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
