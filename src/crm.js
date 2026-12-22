import { json, readJson } from "./inquiries.js";

export const LEAD_STATUSES = new Set([
  "Discovered", "Verified", "Qualified", "Contacted",
  "In Discussion", "Converted", "Rejected", "Cold", "Opted Out"
]);
export const LEAD_NICHES = new Set(["barber", "auto_moto", "clinic_gym", "other"]);
export const WEBSITE_CONDITIONS = new Set(["none", "broken", "social_only", "poor_mobile", "adequate", "unknown"]);
export const CONTACT_METHODS = new Set(["Email", "WhatsApp", "Facebook", "Phone"]);
export const SUPPRESSION_CHANNELS = new Set(["Email", "WhatsApp", "Facebook", "Phone", "All"]);
export const SUPPRESSION_REASONS = new Set(["opt_out", "bounce", "not_interested", "manual"]);
export const VERIFIED_ELIGIBILITY_BASES = new Set([
  "express_consent", "b2b_verified", "inbound_request", "manual_verified"
]);

// Subquery attaching the newest D1-stored WhatsApp draft (written via MCP or automation) to each lead row.
const LEAD_SELECT_WITH_DRAFT = `SELECT l.*,
  COALESCE((
    SELECT m.body_excerpt FROM messages m
    WHERE m.lead_id = l.id
      AND m.provider = 'whatsapp'
      AND m.direction = 'outbound_draft'
      AND m.draft_status IN ('draft', 'approved_manual')
    ORDER BY m.id DESC
    LIMIT 1
  ), '') AS custom_draft
FROM leads l`;

function field(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function foldDiacritics(value) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[șş]/gi, "s")
    .replace(/[țţ]/gi, "t")
    .replace(/[ăâ]/gi, "a")
    .replace(/[î]/gi, "i");
}

export function normalizeText(value) {
  return foldDiacritics(String(value || "").trim().toLowerCase()).replace(/\s+/g, " ");
}

export function isExcludedCity(city) {
  return normalizeText(city) === "ploiesti";
}

function safeWebUrl(value) {
  const raw = field(value, 500);
  if (!raw) return "";
  try {
    const url = new URL(raw);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function canonicalizeFacebookUrl(raw) {
  const href = safeWebUrl(raw);
  if (!href) return null;
  const url = new URL(href);
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (!/(^|\.)facebook\.com$|^fb\.me$/i.test(host)) return null;
  url.protocol = "https:";
  url.hostname = host;
  url.hash = "";
  for (const param of ["fbclid", "utm_source", "utm_medium", "utm_campaign", "ref"]) {
    url.searchParams.delete(param);
  }
  const path = url.pathname.replace(/\/+$/, "") || "/";
  url.pathname = path;
  return url.href;
}

export function canonicalizeContact(method, value) {
  const raw = field(value, 500);
  if (!raw) return "";
  if (method === "Email") {
    const email = raw.toLowerCase();
    return email.length <= 254 && /^[^\s@?#&%]+@[^\s@?#&%]+\.[^\s@?#&%]+$/.test(email) ? email : null;
  }
  if (method === "WhatsApp" || method === "Phone") {
    if (!/^\+?[\d\s().-]+$/.test(raw)) return null;
    const digits = raw.replace(/\D/g, "");
    return /^[1-9]\d{6,14}$/.test(digits) ? digits : null;
  }
  if (method === "Facebook") {
    return canonicalizeFacebookUrl(raw);
  }
  if (method === "All") {
    if (raw.includes("@")) return canonicalizeContact("Email", raw);
    if (/^https?:\/\//i.test(raw)) return canonicalizeFacebookUrl(raw) || raw.toLowerCase();
    if (/^\+?[\d\s().-]+$/.test(raw)) return canonicalizeContact("Phone", raw);
    return raw.toLowerCase();
  }
  return null;
}

export function computeNormalizedKey(businessName, city, country) {
  return [normalizeText(businessName), normalizeText(city), normalizeText(country)]
    .filter(Boolean)
    .join("|");
}

export function scoreLead({ websiteCondition, rating, reviewsCount, contactValue, niche }) {
  let score = 0;
  const reasons = [];
  if (websiteCondition === "none") {
    score += 30;
    reasons.push("NO_WEBSITE");
  } else if (websiteCondition === "broken") {
    score += 25;
    reasons.push("BROKEN_WEBSITE");
  } else if (websiteCondition === "social_only") {
    score += 20;
    reasons.push("SOCIAL_ONLY");
  } else if (websiteCondition === "poor_mobile") {
    score += 15;
    reasons.push("POOR_MOBILE");
  } else if (websiteCondition === "adequate") {
    reasons.push("ADEQUATE_WEBSITE");
  }
  if (typeof rating === "number" && rating >= 4 && typeof reviewsCount === "number" && reviewsCount >= 10) {
    score += 20;
    reasons.push("ESTABLISHED_BUSINESS");
  }
  if (contactValue) {
    score += 15;
    reasons.push("CONTACT_PRESENT");
  }
  if (["barber", "auto_moto", "clinic_gym"].includes(niche)) {
    score += 10;
    reasons.push("PRIORITY_NICHE");
  }
  return { score: Math.max(0, Math.min(100, score)), reasons };
}

export async function isContactSuppressed(db, method, canonicalValue) {
  if (!canonicalValue) return false;
  const phoneEquiv = method === "WhatsApp" || method === "Phone";
  const sql = phoneEquiv
    ? "SELECT id FROM suppressions WHERE normalized_value = ? AND channel IN ('WhatsApp', 'Phone', 'All') LIMIT 1"
    : "SELECT id FROM suppressions WHERE normalized_value = ? AND channel IN (?, 'All') LIMIT 1";
  const row = phoneEquiv
    ? await db.prepare(sql).bind(canonicalValue).first()
    : await db.prepare(sql).bind(canonicalValue, method).first();
  return Boolean(row);
}

export function validateLeadInput(input, { partial = false } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "Invalid payload" };
  const out = {};

  if (!partial || input.business_name !== undefined) {
    const name = field(input.business_name, 160);
    if (!name) return { error: "business_name is required" };
    out.business_name = name;
  }
  if (!partial || input.city !== undefined) out.city = field(input.city, 100);
  if (!partial || input.country !== undefined) {
    let c = String(input.country || "").trim().toUpperCase();
    if (c === "UK") c = "GB";
    if (c && !/^[A-Z]{2}$/.test(c)) return { error: "country must be 2-letter ISO code" };
    out.country = c;
  }
  if (!partial || input.niche !== undefined) {
    const niche = field(input.niche, 30) || "other";
    if (!LEAD_NICHES.has(niche)) return { error: "Invalid niche" };
    out.niche = niche;
  }
  if (!partial || input.website_url !== undefined) {
    const url = safeWebUrl(input.website_url);
    if (url === null) return { error: "Invalid website_url" };
    out.website_url = url;
  }
  if (!partial || input.website_condition !== undefined) {
    const cond = field(input.website_condition, 30) || "unknown";
    if (!WEBSITE_CONDITIONS.has(cond)) return { error: "Invalid website_condition" };
    out.website_condition = cond;
  }
  if (partial && (input.contact_method === undefined) !== (input.contact_value === undefined))
    return {error:"Provide contact method and value together"};
  if (!partial || input.contact_method !== undefined || input.contact_value !== undefined) {
    const method = field(input.contact_method, 20) || "Email";
    if (!CONTACT_METHODS.has(method)) return { error: "Invalid contact_method" };
    const normalized = canonicalizeContact(method, input.contact_value);
    if (normalized === null) return { error: "Invalid contact_value for method" };
    out.contact_method = method;
    out.contact_value = normalized;
  }
  if (!partial || input.source !== undefined) {
    const src = field(input.source, 30) || "manual";
    if (!["manual", "csv", "inquiry"].includes(src)) return { error: "Invalid source" };
    out.source = src;
  }
  if (!partial || input.source_url !== undefined) {
    const srcUrl = safeWebUrl(input.source_url);
    if (srcUrl === null) return { error: "Invalid source_url" };
    out.source_url = srcUrl;
  }
  if (!partial || input.listed_url !== undefined) {
    const listedUrl = safeWebUrl(input.listed_url);
    if (listedUrl === null) return { error: "Invalid listed_url" };
    out.listed_url = listedUrl;
  }
  if (!partial || input.maps_url !== undefined) {
    const mapsUrl = safeWebUrl(input.maps_url);
    if (mapsUrl === null) return { error: "Invalid maps_url" };
    out.maps_url = mapsUrl;
  }
  if (!partial || input.demo_url !== undefined) {
    const demoUrl = safeWebUrl(input.demo_url);
    if (demoUrl === null) return { error: "Invalid demo_url" };
    out.demo_url = demoUrl;
  }
  if (!partial || input.source_lead_id !== undefined) out.source_lead_id = field(input.source_lead_id, 64);
  if (!partial || input.source_date_added !== undefined) out.source_date_added = field(input.source_date_added, 32);
  if (!partial || input.quote_amount !== undefined) out.quote_amount = field(input.quote_amount, 40);
  if (!partial || input.legacy_status !== undefined) out.legacy_status = field(input.legacy_status, 40);

  if (input.rating !== undefined && input.rating !== null && input.rating !== "") {
    const r = Number(input.rating);
    if (!Number.isFinite(r) || r < 0 || r > 5) return { error: "Invalid rating" };
    out.rating = r;
  } else if (!partial) {
    out.rating = null;
  }
  if (input.reviews_count !== undefined && input.reviews_count !== null && input.reviews_count !== "") {
    const rc = Number(input.reviews_count);
    if (!Number.isInteger(rc) || rc < 0) return { error: "Invalid reviews_count" };
    out.reviews_count = rc;
  } else if (!partial) {
    out.reviews_count = null;
  }
  if (input.status !== undefined) {
    if (!LEAD_STATUSES.has(input.status)) return { error: "Invalid status" };
    out.status = input.status;
  } else if (!partial) {
    out.status = "Discovered";
  }
  // H6: Strict boolean validation for outreach_eligible
  if (input.outreach_eligible !== undefined) {
    if (typeof input.outreach_eligible !== "boolean") {
      return { error: "outreach_eligible must be a boolean" };
    }
    out.outreach_eligible = input.outreach_eligible ? 1 : 0;
  }
  if (input.eligibility_basis !== undefined) {
    out.eligibility_basis = field(input.eligibility_basis, 60);
  }
  if (input.approval_evidence !== undefined) out.approval_evidence = field(input.approval_evidence, 500);
  if (input.notes !== undefined) {
    out.notes = field(input.notes, 2000);
  } else if (!partial) {
    out.notes = "";
  }
  return { data: out };
}

// M5: Full multiline-aware CSV parser with unclosed quote & column count checks
export function parseCsv(text) {
  if (typeof text !== "string") return { error: "CSV must be a string", rows: [] };
  const input = text.replace(/\r\n?/g, "\n").trim();
  if (!input) return { error: "Empty CSV", rows: [] };

  const records = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  let closedQuote = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
          closedQuote = true;
        }
      } else {
        cell += ch;
      }
    } else if (closedQuote && ch !== "," && ch !== "\n") {
      return { error: "Unexpected text after closing quote", rows: [] };
    } else if (ch === '"') {
      if (cell.length > 0) return { error: "Malformed quote inside unquoted field", rows: [] };
      inQuotes = true;
    } else if (ch === ",") {
      closedQuote = false;
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n") {
      closedQuote = false;
      row.push(cell.trim());
      if (row.some(c => c !== "")) records.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (inQuotes) return { error: "Unclosed quoted field in CSV", rows: [] };
  row.push(cell.trim());
  if (row.some(c => c !== "")) records.push(row);

  if (records.length < 2) return { error: "CSV must include header and at least one row", rows: [] };
  const headers = records[0].map(h => h.toLowerCase().replace(/\s+/g, "_"));
  const rows = [];
  for (let i = 1; i < records.length; i++) {
    const values = records[i];
    if (values.length !== headers.length) {
      rows.push({ __malformed: `Expected ${headers.length} columns, got ${values.length}` });
      continue;
    }
    const obj = {};
    for (let j = 0; j < headers.length; j++) {
      if (headers[j]) obj[headers[j]] = values[j];
    }
    rows.push(obj);
  }
  return { rows };
}

function mapLegacyWebStatus(raw) {
  const val = String(raw || "").trim().toLowerCase();
  if (val === "no_website" || val === "none") return "none";
  if (val === "broken_site" || val === "broken") return "broken";
  if (val === "social_only") return "social_only";
  if (val === "poor_mobile") return "poor_mobile";
  if (val === "adequate") return "adequate";
  return val ? "unknown" : "none";
}

function mapLegacyStatus(raw) {
  const val = String(raw || "").trim();
  const map = {
    New: "Discovered",
    Contacted: "Contacted",
    "In Discussion": "In Discussion",
    Converted: "Converted",
    Cold: "Cold"
  };
  return map[val] || (LEAD_STATUSES.has(val) ? val : "Discovered");
}

function mapCsvRow(raw) {
  // Support both Windows qualified_leads.csv and leads_tracker.csv schemas
  const channelRaw = raw.contact_method || raw.channel ||
    (raw.email ? "Email" : raw.whatsapp ? "WhatsApp" : raw.phone ? "Phone" : raw.facebook ? "Facebook" : "Email");
  const method = { email: "Email", whatsapp: "WhatsApp", facebook: "Facebook", phone: "Phone" }[channelRaw.toLowerCase()] || channelRaw;
  let contactVal = raw.contact_value || raw.contact_handle || raw.email || raw.whatsapp || raw.phone || raw.facebook || "";

  const historical = raw.contact_handle || raw.phone;
  let reviewNote = "";
  if (historical && contactVal && !canonicalizeContact(method, contactVal)) {
    reviewNote = "Historical contact requires review: " + method + " " + contactVal;
    contactVal = "";
  }

  const webCondRaw = raw.website_condition || raw.current_web_status || raw.gap_type;
  const websiteCondition = webCondRaw ? mapLegacyWebStatus(webCondRaw) : (raw.website_url || raw.website || raw.listed_url ? "unknown" : "none");

  const status = raw.status ? mapLegacyStatus(raw.status) : undefined;
  const country = raw.country || raw.market || "";

  return {
    business_name: raw.business_name || raw.name || raw.business || "",
    city: raw.city || "",
    country,
    niche: (raw.niche || "other").toLowerCase(),
    website_url: raw.website_url || raw.website || "",
    website_condition: websiteCondition,
    contact_method: method,
    contact_value: contactVal,
    source: "csv",
    source_url: raw.source_url || raw.maps_url || raw.listing_url || "",
    listed_url: raw.listed_url || "",
    maps_url: raw.maps_url || "",
    source_lead_id: raw.lead_id || "",
    source_date_added: raw.date_added || "",
    demo_url: raw.demo_url || "",
    quote_amount: raw.quote_amount || "",
    legacy_status: raw.status || "",
    status,
    rating: raw.rating,
    reviews_count: raw.reviews_count || raw.reviews,
    notes: [raw.notes, reviewNote].filter(Boolean).join("\n")
  };
}

function resolveEligibility({ requestedEligible, requestedBasis, existingBasis, existingVerifiedAt, contactValue, city, suppressed, now }) {
  if (suppressed) {
    return { eligible: 0, basis: "suppressed", verifiedAt: existingVerifiedAt || "", forceStatus: "Opted Out" };
  }
  if (isExcludedCity(city)) {
    return { eligible: 0, basis: "excluded_city", verifiedAt: existingVerifiedAt || "", forceStatus: null };
  }
  if (!contactValue) {
    return { eligible: 0, basis: "missing_contact", verifiedAt: existingVerifiedAt || "", forceStatus: null };
  }
  const basis = requestedBasis !== undefined ? requestedBasis : existingBasis;
  if (requestedEligible === 1) {
    if (!VERIFIED_ELIGIBILITY_BASES.has(basis)) {
      return { error: "Enabling outreach_eligible requires a verified eligibility_basis (express_consent, b2b_verified, inbound_request, manual_verified)" };
    }
    return { eligible: 1, basis, verifiedAt: existingVerifiedAt || now, forceStatus: null };
  }
  return {
    eligible: 0,
    basis: basis && basis !== "suppressed" && basis !== "excluded_city" ? basis : "pending_review",
    verifiedAt: existingVerifiedAt || "",
    forceStatus: null
  };
}

export async function crmApi(request, env, pathname) {
  if (!env.DB) return json({ error: "D1 binding unavailable" }, 503);
  const url = new URL(request.url);

  if (pathname === "/api/admin/leads" && request.method === "GET") {
    const clauses = [];
    const params = [];
    const status = url.searchParams.get("status");
    const niche = url.searchParams.get("niche");
    const eligible = url.searchParams.get("eligible");
    const q = url.searchParams.get("q")?.trim().toLowerCase();
    const limit = Math.max(1, Math.min(200, Math.trunc(Number(url.searchParams.get("limit"))) || 50));
    const offset = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(Number(url.searchParams.get("offset"))) || 0));

    if (status && LEAD_STATUSES.has(status)) {
      clauses.push("l.status = ?");
      params.push(status);
    }
    if (niche && LEAD_NICHES.has(niche)) {
      clauses.push("l.niche = ?");
      params.push(niche);
    }
    if (eligible === "1" || eligible === "0") {
      clauses.push("l.outreach_eligible = ?");
      params.push(Number(eligible));
    }
    if (q) {
      clauses.push("(LOWER(l.business_name) LIKE ? OR LOWER(l.city) LIKE ? OR LOWER(l.contact_value) LIKE ? OR LOWER(l.notes) LIKE ?)");
      const like = `%${q}%`;
      params.push(like, like, like, like);
    }

    const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
    const [{ results }, filteredCountRow, countsRow] = await Promise.all([
      env.DB.prepare(`${LEAD_SELECT_WITH_DRAFT} ${where} ORDER BY l.id DESC LIMIT ? OFFSET ?`).bind(...params, limit, offset).all(),
      env.DB.prepare(`SELECT COUNT(*) AS total FROM leads l ${where}`).bind(...params).first(),
      env.DB.prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN qualification_score >= 50 THEN 1 ELSE 0 END) AS qualified,
           SUM(CASE WHEN outreach_eligible = 1 THEN 1 ELSE 0 END) AS eligible,
           SUM(CASE WHEN status = 'Contacted' THEN 1 ELSE 0 END) AS contacted,
           SUM(CASE WHEN status = 'Converted' THEN 1 ELSE 0 END) AS converted
         FROM leads`
      ).first()
    ]);

    return json({
      leads: results,
      total: filteredCountRow?.total || 0,
      limit,
      offset,
      counts: {
        total: countsRow?.total || 0,
        qualified: countsRow?.qualified || 0,
        eligible: countsRow?.eligible || 0,
        contacted: countsRow?.contacted || 0,
        converted: countsRow?.converted || 0
      }
    });
  }

  if (pathname === "/api/admin/leads" && request.method === "POST") {
    const input = await readJson(request);
    const { data, error } = validateLeadInput(input);
    if (error) return json({ error }, 400);

    const now = new Date().toISOString();
    const normKey = computeNormalizedKey(data.business_name, data.city, data.country);
    const suppressed = await isContactSuppressed(env.DB, data.contact_method, data.contact_value);
    const elig = resolveEligibility({
      requestedEligible: data.outreach_eligible ?? 0,
      requestedBasis: data.eligibility_basis,
      existingBasis: "pending_review",
      existingVerifiedAt: "",
      contactValue: data.contact_value,
      city: data.city,
      suppressed,
      now
    });
    if (elig.error) return json({ error: elig.error }, 400);

    if (elig.eligible && (!data.approval_evidence || !data.country)) return json({error:"Market and approval evidence required"},400);
    const { score, reasons } = scoreLead({
      websiteCondition: data.website_condition,
      rating: data.rating,
      reviewsCount: data.reviews_count,
      contactValue: data.contact_value,
      niche: data.niche
    });

    let status = elig.forceStatus || (isExcludedCity(data.city) ? "Rejected" : data.status);

    try {
      const res = await env.DB.prepare(
        `INSERT INTO leads (
          created_at, updated_at, business_name, normalized_key, city, country, niche,
          website_url, website_condition, contact_method, contact_value, source, source_url,
          rating, reviews_count, qualification_score, qualification_reasons, status,
          outreach_eligible, eligibility_basis, notes,
          approval_evidence, verified_at, source_lead_id, source_date_added, demo_url, quote_amount, legacy_status, listed_url, maps_url
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        now, now, data.business_name, normKey, data.city, data.country, data.niche,
        data.website_url, data.website_condition, data.contact_method, data.contact_value,
        data.source, data.source_url, data.rating, data.reviews_count,
        score, JSON.stringify(reasons), status, elig.eligible, elig.basis, data.notes,
        data.approval_evidence || "", elig.verifiedAt, data.source_lead_id, data.source_date_added, data.demo_url,
        data.quote_amount, data.legacy_status, data.listed_url, data.maps_url
      ).run();

      const created = await env.DB.prepare(`${LEAD_SELECT_WITH_DRAFT} WHERE l.id = ?`).bind(res.meta.last_row_id).first();
      return json({ lead: created }, 201);
    } catch (err) {
      if (String(err?.message || "").includes("Invalid recipient approval")) return json({error:"Recipient is blocked or requires historical review"},409);
      if (String(err?.message || "").includes("UNIQUE")) {
        return json({ error: "Duplicate lead identity or source_lead_id" }, 409);
      }
      throw err;
    }
  }

  if (pathname === "/api/admin/leads/import" && request.method === "POST") {
    const input = await readJson(request, 262144);
    if (!input || typeof input.csv !== "string") return json({ error: "CSV string required" }, 400);
    const dryRun = input.dryRun !== false;
    const parsed = parseCsv(input.csv);
    if (parsed.error) return json({ error: parsed.error }, 400);
    const rawRows = parsed.rows;
    if (rawRows.length > 500) return json({ error: "Maximum 500 rows per import" }, 400);

    const inputs = rawRows.map(mapCsvRow).map(row => validateLeadInput(row).data).filter(Boolean);
    const keys = JSON.stringify(inputs.map(row => computeNormalizedKey(row.business_name,row.city,row.country)));
    const ids = JSON.stringify(inputs.map(row => row.source_lead_id).filter(Boolean));
    const contacts = JSON.stringify(inputs.map(row => row.contact_value).filter(Boolean));
    const existingLeads = await env.DB.prepare(
      `SELECT normalized_key,contact_method,contact_value,source_lead_id,status FROM leads
       WHERE normalized_key IN (SELECT value FROM json_each(?))
       OR source_lead_id IN (SELECT value FROM json_each(?))
       OR contact_value IN (SELECT value FROM json_each(?))`
    ).bind(keys,ids,contacts).all();
    const existingIdentity = new Map(
      existingLeads.results.map(r => [`${r.normalized_key}::${r.contact_method}::${r.contact_value}`, r.status])
    );
    const existingSourceIds = new Map(
      existingLeads.results.filter(r => r.source_lead_id).map(r => [r.source_lead_id, r.status])
    );
    const contactHistory = new Set(["Contacted", "In Discussion", "Converted"]);
    const existingContacts = new Set(
      existingLeads.results.filter(r => r.contact_value).map(r => `${r.contact_method}:${r.contact_value}`)
    );
    const suppRows = await env.DB.prepare("SELECT channel, normalized_value FROM suppressions WHERE normalized_value IN (SELECT value FROM json_each(?))").bind(contacts).all();
    const suppSet = new Set(suppRows.results.map(r => `${r.channel}:${r.normalized_value}`));

    const previewRows = [];
    const toInsert = [];
    let duplicates = 0;
    let invalid = 0;
    let suppressed = 0;

    for (let i = 0; i < rawRows.length; i++) {
      if (rawRows[i].__malformed) {
        invalid++;
        previewRows.push({ row: i + 1, business_name: "", outcome: "invalid", reason: rawRows[i].__malformed });
        continue;
      }
      const mapped = mapCsvRow(rawRows[i]);
      const { data, error } = validateLeadInput(mapped);
      if (error) {
        invalid++;
        previewRows.push({ row: i + 1, business_name: mapped.business_name, outcome: "invalid", reason: error });
        continue;
      }
      const isPhoneEquiv = data.contact_method === "WhatsApp" || data.contact_method === "Phone";
      const isSupp = Boolean(
        data.contact_value && (
          suppSet.has(`${data.contact_method}:${data.contact_value}`) ||
          suppSet.has(`All:${data.contact_value}`) ||
          (isPhoneEquiv && (suppSet.has(`WhatsApp:${data.contact_value}`) || suppSet.has(`Phone:${data.contact_value}`)))
        )
      );
      // An explicit opt-out must be reconciled before deduplication can hide it.
      // Preview and commit both use the existing suppression registry, without writing to it.
      if (mapped.status === "Opted Out" && !isSupp) {
        return json({ error: `CSV data row ${i + 1} is marked Opted Out. Verify the contact and add it in Suppressions before previewing again.` }, 409);
      }

      const normKey = computeNormalizedKey(data.business_name, data.city, data.country);
      const identityKey = `${normKey}::${data.contact_method}::${data.contact_value}`;

      const matches = [existingSourceIds.get(data.source_lead_id), existingIdentity.get(identityKey)].filter(Boolean);
      if (matches.length) {
        // Never silently discard a prior contact behind a prospect row or overwrite an owner decision.
        if (contactHistory.has(mapped.status) && matches.some(status => !contactHistory.has(status) && status !== "Opted Out")) {
          return json({ error: `CSV data row ${i + 1} is marked ${mapped.status}. Reconcile its contact history with the duplicate in the CSV or CRM before importing.` }, 409);
        }
        duplicates++;
        previewRows.push({ row: i + 1, business_name: data.business_name, outcome: "duplicate", reason: "Identity or source ID already present. Compare historical status and evidence before merging." });
        continue;
      }

      const contactKey = data.contact_value ? `${data.contact_method}:${data.contact_value}` : "";
      const sharedContact = Boolean(contactKey && existingContacts.has(contactKey));
      if (contactKey) existingContacts.add(contactKey);

      const excluded = isExcludedCity(data.city);
      const { score, reasons } = scoreLead({
        websiteCondition: data.website_condition,
        rating: data.rating,
        reviewsCount: data.reviews_count,
        contactValue: data.contact_value,
        niche: data.niche
      });

      // H5 & H6: Preserve historical status when present; default outreach_eligible = 0 (pending_review)
      let status = mapped.status || (score >= 50 ? "Qualified" : "Discovered");
      let basis = "pending_review";
      if (isSupp) {
        suppressed++;
        status = "Opted Out";
        basis = "suppressed";
      } else if (excluded) {
        status = "Rejected";
        basis = "excluded_city";
      }

      existingIdentity.set(identityKey, status);
      if (data.source_lead_id) existingSourceIds.set(data.source_lead_id, status);
      toInsert.push({ ...data, normKey, score, reasons, status, eligible: 0, basis });
      previewRows.push({
        row: i + 1,
        business_name: data.business_name,
        outcome: isSupp ? "suppressed" : excluded ? "excluded" : sharedContact ? "valid_shared_contact" : "valid",
        score,
        status,
        reason: sharedContact ? "Shares contact with another business" : status
      });
    }

    let inserted = 0;
    let skippedConcurrent = 0;
    if (!dryRun) {
      const now = new Date().toISOString();
      const stmt = env.DB.prepare(
        `INSERT OR IGNORE INTO leads (
          created_at, updated_at, business_name, normalized_key, city, country, niche,
          website_url, website_condition, contact_method, contact_value, source, source_url,
          rating, reviews_count, qualification_score, qualification_reasons, status,
          outreach_eligible, eligibility_basis, notes,
          verified_at, source_lead_id, source_date_added, demo_url, quote_amount, legacy_status, listed_url, maps_url
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`
      );
      const inserts = toInsert.map(item => stmt.bind(
          now, now, item.business_name, item.normKey, item.city, item.country, item.niche,
          item.website_url, item.website_condition, item.contact_method, item.contact_value,
          item.source, item.source_url, item.rating, item.reviews_count,
          item.score, JSON.stringify(item.reasons), item.status, 0, item.basis, item.notes,
          item.source_lead_id, item.source_date_added, item.demo_url,
          item.quote_amount, item.legacy_status, item.listed_url, item.maps_url
        ));
      const historicalRows = rawRows.filter(row => row.lead_id || row.gap_type || row.contact_handle);
      const archive = env.DB.prepare(
        "INSERT OR IGNORE INTO legacy_import_evidence(record_json,imported_at) SELECT value,? FROM json_each(?)"
      ).bind(now,JSON.stringify(historicalRows.map(row=>JSON.stringify(row))));
      const [,...batchRes] = await env.DB.batch([archive,...inserts]);
      for (const r of batchRes) {
        if (r.meta?.changes) inserted++;
        else skippedConcurrent++;
      }
    }

    return json({
      preview: dryRun,
      total: rawRows.length,
      valid: toInsert.length,
      inserted: dryRun ? 0 : inserted,
      duplicates: duplicates + skippedConcurrent,
      invalid,
      suppressed,
      rows: previewRows
    });
  }

  const leadMatch = pathname.match(/^\/api\/admin\/leads\/([1-9]\d*)$/);
  if (leadMatch) {
    const id = Number(leadMatch[1]);
    if (request.method === "PATCH") {
      const existing = await env.DB.prepare("SELECT * FROM leads WHERE id = ?").bind(id).first();
      if (!existing) return json({ error: "Lead not found" }, 404);
      const input = await readJson(request);
      const { data, error } = validateLeadInput(input, { partial: true });
      if (error) return json({ error }, 400);

      if (!Number.isSafeInteger(input.version) || input.version < 1) return json({error:"Current version required"},400);
      if (input.version !== existing.version) return json({error:"Stale lead version"},409);
      const merged = { ...existing, ...data };
      const identityChanged = ["contact_method","contact_value","country"].some(key => merged[key] !== existing[key]);
      if (identityChanged) {
        merged.outreach_eligible = 0;
        merged.eligibility_basis = "pending_review";
        merged.approval_evidence = "";
        merged.verified_at = "";
      }
      const now = new Date().toISOString();
      const suppressed = await isContactSuppressed(env.DB, merged.contact_method, merged.contact_value);
      const elig = resolveEligibility({
        requestedEligible: merged.status === "Opted Out" ? 0 : merged.outreach_eligible,
        requestedBasis: data.eligibility_basis,
        existingBasis: merged.eligibility_basis,
        existingVerifiedAt: merged.verified_at,
        contactValue: merged.contact_value,
        city: merged.city,
        suppressed,
        now
      });
      if (elig.eligible && canonicalizeContact(merged.contact_method,merged.contact_value)!==merged.contact_value)
        return json({error:"Normalize historical recipient before approval"},409);
      if (elig.error) return json({ error: elig.error }, 400);

      const { score, reasons } = scoreLead({
        websiteCondition: merged.website_condition,
        rating: merged.rating,
        reviewsCount: merged.reviews_count,
        contactValue: merged.contact_value,
        niche: merged.niche
      });

      if (!existing.outreach_eligible && elig.eligible && (!data.approval_evidence || !data.eligibility_basis))
        return json({error:"Fresh approval evidence and basis required"},400);
      const status = elig.forceStatus || merged.status;
      const normKey = computeNormalizedKey(merged.business_name, merged.city, merged.country);
      if (elig.eligible && (!merged.country || !merged.approval_evidence)) return json({error:"Market and approval evidence required"},400);
      const bindParams = [
        now, merged.business_name, normKey, merged.city, merged.country,
        merged.niche, merged.website_url, merged.website_condition, merged.contact_method,
        merged.contact_value, merged.source_url, merged.rating, merged.reviews_count,
        score, JSON.stringify(reasons), status, elig.eligible, elig.basis, elig.eligible ? elig.verifiedAt : "",
        elig.eligible ? merged.approval_evidence : "", merged.notes, id, input.version
      ];


      try {
        const res = await env.DB.prepare(
          `UPDATE leads SET
            updated_at = ?, business_name = ?, normalized_key = ?, city = ?, country = ?,
            niche = ?, website_url = ?, website_condition = ?, contact_method = ?,
            contact_value = ?, source_url = ?, rating = ?, reviews_count = ?,
            qualification_score = ?, qualification_reasons = ?, status = ?,
            outreach_eligible = ?, eligibility_basis = ?, verified_at = ?, approval_evidence = ?, notes = ?,
            version = version + 1
           WHERE id = ? AND version = ?`
        ).bind(...bindParams).run();

        if (!res.meta?.changes) {
          return json({ error: "Conflict: lead was modified concurrently" }, 409);
        }
        // Clear pending D1 WhatsApp drafts when the owner marks a queued draft sent or flags a bad number.
        if (input.mark_draft_sent === true || input.dismiss_draft === true) {
          const nextDraftStatus = input.mark_draft_sent === true ? "sent_manual" : "rejected";
          await env.DB.prepare(
            `UPDATE messages
             SET draft_status = ?, updated_at = ?
             WHERE lead_id = ?
               AND provider = 'whatsapp'
               AND direction = 'outbound_draft'
               AND draft_status IN ('draft', 'approved_manual')`
          ).bind(nextDraftStatus, now, id).run();
        }
        const updated = await env.DB.prepare(`${LEAD_SELECT_WITH_DRAFT} WHERE l.id = ?`).bind(id).first();
        return json({ lead: updated });
      } catch (err) {
        if (String(err?.message || "").includes("Invalid recipient approval")) return json({error:"Recipient is blocked or requires historical review"},409);
      if (String(err?.message || "").includes("UNIQUE")) {
          return json({ error: "Duplicate lead identity" }, 409);
        }
        throw err;
      }
    }
    if (request.method === "DELETE") {
      const res = await env.DB.prepare("DELETE FROM leads WHERE id = ?").bind(id).run();
      return res.meta.changes ? json({ success: true }) : json({ error: "Lead not found" }, 404);
    }
    return json({ error: "Method not allowed" }, 405);
  }

  if (pathname === "/api/admin/suppressions" && request.method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM suppressions ORDER BY id DESC LIMIT 500").all();
    return json({ suppressions: results });
  }

  if (pathname === "/api/admin/suppressions" && request.method === "POST") {
    const input = await readJson(request);
    if (!input) return json({ error: "Invalid payload" }, 400);
    const channel = field(input.channel, 20) || "Email";
    if (!SUPPRESSION_CHANNELS.has(channel)) return json({ error: "Invalid channel" }, 400);
    const reason = field(input.reason, 30) || "opt_out";
    if (!SUPPRESSION_REASONS.has(reason)) return json({ error: "Invalid reason" }, 400);
    const normalized = canonicalizeContact(channel, input.value);
    if (!normalized) return json({ error: "Invalid contact value" }, 400);

    const now = new Date().toISOString();
    const notes = field(input.notes, 500);
    await env.DB.prepare(
      `INSERT INTO suppressions (created_at, channel, normalized_value, reason, notes)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(channel, normalized_value) DO UPDATE SET reason = excluded.reason, notes = excluded.notes`
    ).bind(now, channel, normalized, reason, notes).run();

    return json({ success: true }, 201);
  }

  const suppMatch = pathname.match(/^\/api\/admin\/suppressions\/([1-9]\d*)$/);
  if (suppMatch) {
    if (request.method === "DELETE") {
      const res = await env.DB.prepare("DELETE FROM suppressions WHERE id = ?").bind(Number(suppMatch[1])).run();
      return res.meta.changes ? json({ success: true }) : json({ error: "Suppression not found" }, 404);
    }
    return json({ error: "Method not allowed" }, 405);
  }

  return json({ error: "Not found" }, 404);
}
