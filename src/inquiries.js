import { isRegion } from "./regions.js";
import { buildInquiryOutboxStatement, dispatchNotificationByKey } from "./notifications.js";

const statuses = new Set(["New", "Replied", "Preview Sent", "Won", "Archived"]);
const methods = new Set(["Facebook", "Email", "WhatsApp"]);

export function json(data, status = 200) {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}

export async function readJson(request, maxBytes = 16384) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") || "")) return null;
  try {
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let body = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
    const result = JSON.parse(body + decoder.decode());
    return result && typeof result === "object" && !Array.isArray(result) ? result : null;
  } catch {
    return null;
  }
}

function field(value, max) {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length > max ? null : text;
}

function webUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export function validateInquiry(input) {
  if (!input || input.website_hp) return null;
  const business = field(input.business, 120);
  const listing = webUrl(field(input.link, 500));
  const method = input.contact_method;
  let contact = field(input.contact_value, 500);
  const notes = field(input.notes, 1500);
  if (!business || !listing || !contact || notes === null || !methods.has(method)) return null;
  if (method === "Facebook") {
    const url = webUrl(contact);
    if (!url || !/(^|\.)facebook\.com$|^fb\.me$/i.test(url.hostname)) return null;
    contact = url.href;
  } else if (method === "Email") {
    if (contact.length > 254 || !/^[^\s@?#&%]+@[^\s@?#&%]+\.[^\s@?#&%]+$/.test(contact)) return null;
  } else {
    if (!/^\+?[\d\s().-]+$/.test(contact)) return null;
    contact = contact.replace(/\D/g, "");
    if (!/^[1-9]\d{6,14}$/.test(contact)) return null;
  }
  return { business, listing: listing.href, method, contact, notes };
}

async function rateLimitKey(request, env) {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  const forwardedIp = env.LOCAL_DEV === "true"
    ? request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim()
    : "";
  const ip = cfIp || forwardedIp || (env.LOCAL_DEV === "true" ? "loopback" : "");
  const secret = env.RATE_LIMIT_SALT || (env.LOCAL_DEV === "true" ? "studio-rl-dev" : "");
  if (!secret || !ip) throw new Error("Trusted rate-limit configuration unavailable");
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(ip));
  return Array.from(new Uint8Array(sig), b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

export async function checkInquiryRateLimit(request, env, ctx) {
  if (!env.DB) return { limited: false };
  const parsed = Number(env.INQUIRY_RATE_LIMIT);
  const limit = Number.isInteger(parsed) && parsed > 0 ? parsed : 5;
  const nowSec = Math.floor(Date.now() / 1000);
  const windowSec = 900;
  const key = await rateLimitKey(request, env);
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, count, expires_at)
     VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN rate_limits.expires_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
       expires_at = CASE WHEN rate_limits.expires_at <= ? THEN excluded.expires_at ELSE rate_limits.expires_at END
     RETURNING count, expires_at`
  ).bind(key, nowSec + windowSec, nowSec, nowSec).first();
  if (row && row.count === 1 && ctx?.waitUntil) {
    ctx.waitUntil(env.DB.prepare("DELETE FROM rate_limits WHERE expires_at <= ?").bind(nowSec).run().catch(() => {}));
  }
  if (row && row.count > limit) {
    return { limited: true, retryAfter: Math.max(1, row.expires_at - nowSec) };
  }
  return { limited: false };
}

export async function createInquiry(request, env, ctx, inferredRegion, allowedRegions = null) {
  const rate = await checkInquiryRateLimit(request, env, ctx);
  if (rate.limited) {
    return Response.json(
      { error: "Too many requests" },
      { status: 429, headers: { "cache-control": "no-store", "retry-after": String(rate.retryAfter) } }
    );
  }
  const input = await readJson(request);
  const lead = validateInquiry(input);
  if (!lead) return json({ error: "Invalid inquiry" }, 400);

  // Only honor client-submitted region when it belongs to the visitor's allowed pricing tier.
  const allowed = Array.isArray(allowedRegions) ? allowedRegions : null;
  const region = isRegion(input.region) && (!allowed || allowed.includes(input.region))
    ? input.region
    : inferredRegion;
  const country = /^[A-Z]{2}$/.test(request.cf?.country || "") ? request.cf.country : null;

  // H3: Persist inquiry and notification outbox row atomically in one D1 batch
  if (env.DB) {
    // Reuse the atomic outbox marker on retries. Changed details are a new request.
    const token = typeof input.submission_id === "string" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.submission_id)
      ? input.submission_id : crypto.randomUUID();
    const bytes = new TextEncoder().encode(JSON.stringify([token, region, lead]));
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const dedupeKey = "inquiry:" + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("") + ":created";
    const [insert] = await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO inquiries (created_at, region, country, business_name, listing_url, contact_method, contact_value, notes) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM notifications WHERE dedupe_key = ?)"
      ).bind(new Date().toISOString(), region, country, lead.business, lead.listing, lead.method, lead.contact, lead.notes, dedupeKey),
      buildInquiryOutboxStatement(env.DB, { dedupeKey, label: lead.business })
    ]);
    if (insert.meta.changes === 0) return json({ success: true }, 201);
    const work = dispatchNotificationByKey(env, dedupeKey).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(work);
    else await work;
  } else {
    console.warn("D1 binding unavailable");
    if (env.LOCAL_DEV !== "true") return json({ error: "Inquiry storage unavailable" }, 503);
  }

  return json({ success: true }, 201);
}
export async function adminApi(request, env, pathname) {
  const match = pathname.match(/^\/api\/admin\/inquiries(?:\/([1-9]\d*))?$/);
  if (!match) return json({ error: "Not found" }, 404);
  if (!env.DB) return json({ error: "D1 binding unavailable" }, 503);
  const id = Number(match[1]);
  if (!match[1] && request.method === "GET") {
    const url = new URL(request.url);
    const limit = Math.max(1, Math.min(200, Math.trunc(Number(url.searchParams.get("limit"))) || 100));
    const offset = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(Number(url.searchParams.get("offset"))) || 0));
    const status = url.searchParams.get("status") || "";
    const query = "%" + (url.searchParams.get("q") || "").trim() + "%";
    const where = "WHERE (?='' OR status=?) AND (business_name LIKE ? OR contact_value LIKE ? OR listing_url LIKE ? OR notes LIKE ? OR admin_notes LIKE ? OR region LIKE ?)";
    const params = [status,status,...Array(6).fill(query)];
    const [{ results }, filtered, countsRow] = await Promise.all([
      env.DB.prepare("SELECT * FROM inquiries "+where+" ORDER BY id DESC LIMIT ? OFFSET ?").bind(...params,limit, offset).all(),
      env.DB.prepare("SELECT count(*) AS total FROM inquiries "+where).bind(...params).first(),
      env.DB.prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'New' THEN 1 ELSE 0 END) AS new_count,
           SUM(CASE WHEN status IN ('Replied', 'Preview Sent') THEN 1 ELSE 0 END) AS progress_count,
           SUM(CASE WHEN status = 'Won' THEN 1 ELSE 0 END) AS won_count
         FROM inquiries`
      ).first()
    ]);
    return json({
      inquiries: results,
      total: filtered.total,
      limit,
      offset,
      counts: {
        total: countsRow?.total || 0,
        new: countsRow?.new_count || 0,
        progress: countsRow?.progress_count || 0,
        won: countsRow?.won_count || 0
      }
    });
  }
  if (Number.isSafeInteger(id) && request.method === "PATCH") {
    // Allow both the original and edited notes, including JSON escape sequences.
    const input = await readJson(request, 26_000);
    const notes = field(input?.admin_notes, 2000);
    if (!input || !statuses.has(input.status) || typeof input.admin_notes !== "string" || notes === null) {
      return json({ error: "Invalid status or notes" }, 400);
    }
    const previous = input.previous;
    if (typeof previous?.status !== "string" || typeof previous.admin_notes !== "string") {
      return json({ error: "Reload the inquiry before saving" }, 409);
    }
    // Compare and update atomically. An archive also saves the editor's notes.
    const result = await env.DB.prepare(
      "UPDATE inquiries SET status = ?, admin_notes = ? WHERE id = ? AND status = ? AND COALESCE(admin_notes, '') = ?"
    ).bind(input.status, notes, id, previous.status, previous.admin_notes).run();
    return result.meta.changes ? json({ success: true }) : json({ error: "Inquiry changed or removed" }, 409);
  }
  if (Number.isSafeInteger(id) && request.method === "DELETE") {
    // Compare in the delete statement so a concurrent save cannot slip past a separate read.
    const previous = (await readJson(request))?.previous;
    if (typeof previous?.status !== "string" || typeof previous.admin_notes !== "string") {
      return json({ error: "Reload the inquiry before deleting" }, 409);
    }
    const result = await env.DB.prepare(
      "DELETE FROM inquiries WHERE id = ? AND status = ? AND COALESCE(admin_notes, '') = ?"
    ).bind(id, previous.status, previous.admin_notes).run();
    return result.meta.changes ? json({ success: true }) : json({ error: "Inquiry changed or removed" }, 409);
  }
  return json({ error: "Method not allowed" }, 405);
}
