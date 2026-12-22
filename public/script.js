const meta = name => document.querySelector('meta[name="' + name + '"]');
const form = document.querySelector("form");
const submitButton = form.querySelector('button[type="submit"]');
const contact = form.elements.contact_value;
const method = form.elements.contact_method;
const contactLabel = document.querySelector("#contact-label");
const pickers = document.querySelectorAll("[data-region-picker]");
const feedback = document.querySelector("#feedback");
const themeToggle = document.querySelector("#theme-toggle");
const methods = {
  Facebook: { type: "url", key: "facebookValue", autocomplete: "url" },
  Email: { type: "email", key: "emailValue", autocomplete: "email" },
  WhatsApp: { type: "tel", key: "whatsappValue", autocomplete: "tel" }
};
const previewRegion = new URLSearchParams(location.search).get("preview_region");
const previewQuery = previewRegion ? "?preview_region=" + encodeURIComponent(previewRegion) : "";
let region = meta("pm-region")?.content || "US";
let confirmed = meta("pm-region-confirmed")?.content === "true";
let feedbackKey = "";
let retryAt = 0;
let submissionId;

function showRetryTime() {
  feedbackKey = "retryAfter";
  const label = regions?.[region]?.copy.retryAfter || (region === "RO"
    ? "Prea multe încercări. Scrieți-mi prin e-mail sau încercați din nou după ora"
    : "Too many attempts. Email me directly or try again after");
  feedback.textContent = label + " " + new Date(retryAt).toLocaleTimeString() + ".";
}
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  if (!themeToggle) return;
  const isDark = theme === "dark";
  themeToggle.setAttribute("aria-pressed", String(isDark));
  const labels = regions?.[region]?.copy || (region === "RO"
    ? { light: "Luminos", dark: "Întunecat" } : { light: "Light", dark: "Dark" });
  themeToggle.textContent = isDark ? labels.light : labels.dark;
  themeToggle.setAttribute("aria-label", region === "RO" ? "Temă întunecată" : "Dark theme");
}

function setupTheme() {
  const current = document.documentElement.dataset.theme
    || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  applyTheme(current);
  if (themeToggle) {
    themeToggle.addEventListener("click", () => {
      const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      try { localStorage.setItem("pm_theme", next); } catch { /* Storage can be disabled. */ }
      applyTheme(next);
    });
  }
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", event => {
    let saved = null;
    try { saved = localStorage.getItem("pm_theme"); } catch { /* Ignore storage errors. */ }
    if (saved !== "dark" && saved !== "light") applyTheme(event.matches ? "dark" : "light");
  });
}

function updateContact(clearValue = false) {
  const config = methods[method.value];
  const label = regions?.[region]?.copy[config.key] || ({
    facebookValue: "Facebook profile or Page link",
    emailValue: "Email address",
    whatsappValue: "WhatsApp number with country code"
  })[config.key];
  contact.type = config.type;
  contact.autocomplete = config.autocomplete;
  contact.placeholder = label;
  contactLabel.dataset.text = config.key;
  contactLabel.textContent = label;
  if (clearValue) contact.value = "";
}

let regions;

function applyRegion(next) {
  if (!regions || !Object.hasOwn(regions, next)) return;
  const config = regions[next];
  region = next;
  document.documentElement.lang = config.lang;
  for (const element of document.querySelectorAll("[data-text]")) {
    element.textContent = config.copy[element.dataset.text];
  }
  for (const picker of pickers) picker.value = next;
  for (const element of document.querySelectorAll("[data-region-label]")) element.textContent = config.label;
  for (const link of document.querySelectorAll("[data-demo]")) {
    const project = config.projects[link.dataset.demo];
    link.href = project.url;
    link.querySelector("img").src = project.image;
  }
  applyTheme(document.documentElement.dataset.theme);
  document.title = config.copy.title;
  meta("description").content = config.copy.desc;
  for (const [key, value] of Object.entries({
    title: config.copy.title, description: config.copy.desc,
    image: location.origin + (config.previewImage || "/assets/barber_preview.webp"),
    locale: config.locale
  })) {
    const tag = document.querySelector('meta[property="og:' + key + '"]');
    if (tag) tag.content = value;
  }
  if (!contact.value) method.value = config.method;
  updateContact();
  form.elements.region.value = next;
  if (feedbackKey === "retryAfter") showRetryTime();
  else if (feedbackKey) feedback.textContent = config.copy[feedbackKey];
}

function saveRegion(next) {
  if (!regions || !Object.hasOwn(regions, next)) return;
  applyRegion(next);
  confirmed = true;
  try { localStorage.setItem("pm_region_v2", next); } catch { /* Storage can be disabled. */ }
  // Serialize writes so rapid switches always leave the last selected cookie in place.
  regionWrite = regionWrite.then(() => fetch("/api/region" + previewQuery, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ region: next })
  })).catch(() => { /* Keep the browser fallback when the network is unavailable. */ });
}
let regionWrite = Promise.resolve();

async function setupRegions() {
  for (const picker of pickers) picker.disabled = true;
  try {
    const response = await fetch("/api/regions" + previewQuery);
    if (!response.ok) return;
    regions = await response.json();
    // Hide the currency switcher whenever only one regional pricing tier applies.
    if (Object.keys(regions).length <= 1) {
      for (const picker of pickers) {
        const wrapper = picker.closest(".region");
        if (wrapper) wrapper.hidden = true;
      }
      return;
    }
    if (!confirmed && !submitButton.disabled) {
      let saved;
      try { saved = localStorage.getItem("pm_region_v2"); } catch { /* Continue with edge selection. */ }
      if (saved && Object.hasOwn(regions, saved) && saved !== region) saveRegion(saved);
    }
    for (const picker of pickers) {
      for (const opt of [...picker.options]) {
        if (!Object.hasOwn(regions, opt.value)) opt.remove();
      }
      if (Object.hasOwn(regions, region)) picker.value = region;
      picker.disabled = submitButton.disabled;
      picker.addEventListener("change", () => saveRegion(picker.value));
    }
  } catch {
    // The edge-rendered page and form remain usable.
  }
}

// The receipt belongs only to the last confirmed request.
form.addEventListener("input", () => {
  if (feedbackKey !== "success") return;
  feedbackKey = "";
  feedback.textContent = "";
});

function clearFieldError() {
  if (!["businessError", "listingError", "phoneError", "lengthError", "facebookError", "emailError"].includes(feedbackKey)) return;
  feedbackKey = "";
  feedback.textContent = "";
}

form.elements.business.addEventListener("input", clearFieldError);
form.elements.link.addEventListener("input", clearFieldError);
contact.addEventListener("input", clearFieldError);
method.addEventListener("change", () => {
  clearFieldError();
  updateContact(true);
});
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (submitButton.disabled) return;
  if (Date.now() < retryAt) return showRetryTime();
  const show = (key, fallback) => {
    feedbackKey = key;
    feedback.textContent = regions?.[region]?.copy[key] || fallback;
  };
  if (!form.elements.business.value.trim()) {
    show("businessError", region === "RO" ? "Introduceți numele afacerii." : "Enter your business name.");
    form.elements.business.focus();
    return;
  }
  // Native maxlength silently cuts pasted URLs, potentially changing the destination.
  const tooLong = [form.elements.link, contact].find(input => input.value.trim().length > 500);
  if (tooLong) {
    show("lengthError", region === "RO"
      ? "Scurtați acest câmp la cel mult 500 de caractere."
      : "Shorten this field to 500 characters or fewer.");
    tooLong.focus();
    return;
  }
  let listing;
  try { listing = new URL(form.elements.link.value.trim()); } catch { /* Report the field below. */ }
  if (!listing || !["http:", "https:"].includes(listing.protocol) || listing.username || listing.password) {
    show("listingError", region === "RO"
      ? "Introduceți un link public care începe cu https:// sau http://."
      : "Enter a public listing link starting with https:// or http://.");
    form.elements.link.focus();
    return;
  }
  const value = contact.value.trim();
  if (method.value === "Facebook") {
    let url;
    try { url = new URL(value); } catch { /* Show the same hint for malformed links. */ }
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        !/(^|\.)facebook\.com$|^fb\.me$/i.test(url.hostname)) {
      show("facebookError", region === "RO"
        ? "Introduceți linkul profilului sau paginii de Facebook de pe facebook.com sau fb.me."
        : "Enter a Facebook profile or Page link from facebook.com or fb.me.");
      contact.focus();
      return;
    }
  } else if (method.value === "Email") {
    if (value.length > 254 || !/^[^\s@?#&%]+@[^\s@?#&%]+\.[^\s@?#&%]+$/.test(value)) {
      show("emailError", region === "RO"
        ? "Introduceți o adresă de e-mail completă, de exemplu nume@example.com."
        : "Enter a complete email address, such as name@example.com.");
      contact.focus();
      return;
    }
  } else if (method.value === "WhatsApp") {
    const phone = value;
    if (!/^\+?[\d\s().-]+$/.test(phone) || !/^[1-9]\d{6,14}$/.test(phone.replace(/\D/g, ""))) {
      show("phoneError", region === "RO"
        ? "Introduceți numărul cu prefix internațional. Pentru România, înlocuiți primul 0 cu +40."
        : "Enter your WhatsApp number with a country code.");
      contact.focus();
      return;
    }
  }
  // Capture values before disabling controls. A delayed success resets only the submitted draft.
  // A lost confirmation leaves the same submission available for a manual retry.
  submissionId ??= crypto.randomUUID();
  const body = JSON.stringify({ ...Object.fromEntries(new FormData(form)), submission_id: submissionId });
  const controls = form.querySelectorAll(":enabled");
  for (const control of controls) control.disabled = true;
  // Region selectors sit outside the form but determine the submitted offer.
  for (const picker of pickers) picker.disabled = true;
  show("sending", "Sending your request…");
  try {
    const response = await fetch(form.action, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(20000)
    });
    if (response.status === 429) {
      const seconds = Number(response.headers.get("Retry-After"));
      // The intake API uses a 15-minute window. Ignore invalid or unexpected delays.
      if (Number.isInteger(seconds) && seconds > 0 && seconds <= 900) {
        retryAt = Date.now() + seconds * 1000;
        return showRetryTime();
      }
    }
    // Only clear the visitor's details after the intake API confirms the save.
    if (response.status !== 201 || (await response.json())?.success !== true) {
      throw new Error("Inquiry was not confirmed");
    }
    submissionId = undefined;
    form.reset();
    form.elements.region.value = region;
    if (regions && Object.hasOwn(regions, region)) method.value = regions[region].method;
    updateContact();
    show("success", "Your request has been sent.");
  } catch {
    show("error", "I couldn’t confirm receipt. Please retry here without changing the form, or email me directly.");
  } finally {
    for (const control of controls) control.disabled = false;
    if (regions && Object.keys(regions).length > 1) {
      for (const picker of pickers) picker.disabled = false;
    }
  }
});

setupTheme();
setupRegions();
