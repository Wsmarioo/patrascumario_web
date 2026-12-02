const endpoint = "/api/admin/inquiries";
const statuses = ["New", "Replied", "Preview Sent", "Won", "Archived"];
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
  if (!response.ok) throw new Error("Request failed");
  return response.json();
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

function updateView() {
  const query = search.value.trim().toLowerCase();
  let visible = 0;
  for (const lead of leads) {
    const matchesStatus = filter === "All" || lead.status === filter;
    const matchesSearch = [lead.business_name, lead.listing_url, lead.contact_value, lead.notes, lead.admin_notes, lead.region]
      .some(value => value?.toLowerCase().includes(query));
    cards.get(lead.id).hidden = !(matchesStatus && matchesSearch);
    if (matchesStatus && matchesSearch) visible++;
  }
  feedback.textContent = visible ? visible + " shown" : "No inquiries match this view.";
  for (const [id, value] of Object.entries({
    total: leads.length, new: leads.filter(lead => lead.status === "New").length,
    progress: leads.filter(lead => ["Replied", "Preview Sent"].includes(lead.status)).length,
    won: leads.filter(lead => lead.status === "Won").length
  })) document.getElementById(id).textContent = value;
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
      updateView();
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
    updateView();
  });
  filters.append(button);
}
search.addEventListener("input", updateView);
api(endpoint).then(data => {
  leads = data.inquiries;
  for (const lead of leads) renderLead(lead);
  updateView();
}).catch(() => { feedback.textContent = "Could not load inquiries. Check your Access session and D1 binding, then refresh."; });
