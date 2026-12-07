import { isRegion } from "./regions.js";
import { notifyEvent } from "./notifications.js";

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
  return typeof value === "string" ? value.trim().slice(0, max) : "";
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
  if (!business || !listing || !methods.has(method)) return null;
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
  return { business, listing: listing.href, method, contact, notes: field(input.notes, 1500) };
}

async function rateLimitKey(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "unknown";
  const salt = env.RATE_LIMIT_SALT || "studio-rl-v1";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${ip}`));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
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

export async function createInquiry(request, env, ctx, inferredRegion) {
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

  // Resolve region and Cloudflare edge country metadata.
  const region = isRegion(input.region) ? input.region : inferredRegion;
  const country = /^[A-Z]{2}$/.test(request.cf?.country || "") ? request.cf.country : null;

  // Persist the inquiry directly to Cloudflare D1 for the /admin dashboard.
  if (env.DB) {
    const res = await env.DB.prepare(
      "INSERT INTO inquiries (created_at, region, country, business_name, listing_url, contact_method, contact_value, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(new Date().toISOString(), region, country, lead.business, lead.listing, lead.method, lead.contact, lead.notes).run();
    const inquiryId = res?.meta?.last_row_id;
    if (inquiryId) {
      const work = notifyEvent(env, {
        dedupeKey: `inquiry:${inquiryId}:created`,
        eventType: "inquiry_created",
        label: lead.business
      }).catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(work);
      else await work;
    }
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
    const { results } = await env.DB.prepare("SELECT * FROM inquiries ORDER BY id DESC").all();
    return json({ inquiries: results });
  }
  if (Number.isSafeInteger(id) && request.method === "PATCH") {
    const input = await readJson(request);
    if (!input || !statuses.has(input.status) || typeof input.admin_notes !== "string") {
      return json({ error: "Invalid status or notes" }, 400);
    }
    const result = await env.DB.prepare("UPDATE inquiries SET status = ?, admin_notes = ? WHERE id = ?")
      .bind(input.status, field(input.admin_notes, 2000), id).run();
    if (result.meta.changes && input.status === "Replied") {
      const row = await env.DB.prepare("SELECT business_name FROM inquiries WHERE id = ?").bind(id).first();
      await notifyEvent(env, {
        dedupeKey: `inquiry:${id}:replied`,
        eventType: "reply_received",
        label: row?.business_name || `Inquiry #${id}`
      }).catch(() => {});
    }
    return result.meta.changes ? json({ success: true }) : json({ error: "Inquiry not found" }, 404);
  }
  if (Number.isSafeInteger(id) && request.method === "DELETE") {
    const result = await env.DB.prepare("DELETE FROM inquiries WHERE id = ?").bind(id).run();
    return result.meta.changes ? json({ success: true }) : json({ error: "Inquiry not found" }, 404);
  }
  return json({ error: "Method not allowed" }, 405);
}
