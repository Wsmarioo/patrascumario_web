import { retryPendingAndFailedNotifications } from "./notifications.js";
import {
  regions,
  isRegion,
  resolveRegion,
  allowedRegionsForRequest,
  canSelectRegion,
  publicRegionsFor
} from "./regions.js";
import { json, readJson, createInquiry, adminApi } from "./inquiries.js";
import { crmApi } from "./crm.js";
import { automationApi, runAutomationBatch } from "./automation.js";
import { communicationsApi } from "./communications.js";
import { canAccessAdmin, hasSameOrigin } from "./access.js";

const DEMO_HUB_URL = "https://web-studio-demos.bypatrascumario.workers.dev/";

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function privateResponse(body, init = {}) {
  const headers = new Headers(init.headers);
  for (const header of ["etag", "last-modified", "content-length"]) headers.delete(header);
  headers.set("cache-control", "private, no-store");
  return new Response(body, { ...init, headers });
}

export function renderHome(response, state, origin, allowed = null) {
  const { region, confirmed } = state;
  const config = regions[region];
  const allowedList = Array.isArray(allowed) ? allowed : [region];
  const contactLabel = config.copy[config.method === "WhatsApp" ? "whatsappValue" : "facebookValue"];
  // Escape "<" so raw JSON-LD inside <script> can never break out of the tag.
  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "ProfessionalService",
    name: "Patrascu Mario - Web design",
    url: origin + "/",
    email: "bypatrascumario@gmail.com",
    description: config.copy.desc,
    founder: { "@type": "Person", name: "Patrascu Mario" }
  }, null, 2).replaceAll("<", "\\u003c");
  const rewriter = new HTMLRewriter()
    .on("html", { element: el => el.setAttribute("lang", config.lang) })
    .on("head", { element: el => el.append(
      '<meta name="pm-region" content="' + region + '"><meta name="pm-region-confirmed" content="' + confirmed + '">',
      { html: true }
    ) })
    .on("title", { element: el => el.setInnerContent(config.copy.title) })
    .on('script[type="application/ld+json"]', { element: el => el.setInnerContent(jsonLd, { html: true }) })
    .on("[data-text]", { element(el) {
      const key = el.getAttribute("data-text");
      if (Object.hasOwn(config.copy, key)) el.setInnerContent(config.copy[key]);
    } })
    .on("[data-region-label]", { element: el => el.setInnerContent(config.label) })
    .on(".region", { element(el) {
      if (allowedList.length <= 1) el.setAttribute("hidden", "");
    } })
    .on("[data-region-picker] option", { element(el) {
      const value = el.getAttribute("value");
      if (!allowedList.includes(value)) el.remove();
      else if (value === region) el.setAttribute("selected", "");
      else el.removeAttribute("selected");
    } })
    .on('select[name="contact_method"] option', { element(el) {
      if (el.getAttribute("value") === config.method) el.setAttribute("selected", "");
    } })
    .on("#contact-label", { element(el) {
      el.setAttribute("data-text", config.method === "WhatsApp" ? "whatsappValue" : "facebookValue");
      el.setInnerContent(contactLabel);
    } })
    .on('input[name="contact_value"]', { element(el) {
      el.setAttribute("type", config.method === "WhatsApp" ? "tel" : "url");
      el.setAttribute("placeholder", contactLabel);
    } })
    .on('input[name="region"]', { element: el => el.setAttribute("value", region) })
    .on("[data-demo]", { element: el => el.setAttribute("href", config.projects[el.getAttribute("data-demo")].url) })
    .on("[data-hub]", { element: el => el.setAttribute("href", DEMO_HUB_URL) })
    .on("[data-preview-img]", { element(el) {
      el.setAttribute("src", config.projects[el.getAttribute("data-preview-img")].image);
    } })
    .on("meta[content]", { element(el) {
      const values = {
        description: config.copy.desc,
        "og:type": "website",
        "og:title": config.copy.title,
        "og:description": config.copy.desc,
        "og:image": origin + config.previewImage,
        "og:locale": config.locale,
        "og:url": origin + "/"
      };
      const key = el.getAttribute("property") || el.getAttribute("name");
      if (Object.hasOwn(values, key)) el.setAttribute("content", values[key]);
    } });
  const result = rewriter.transform(response);
  return privateResponse(result.body, { status: result.status, headers: result.headers });
}

async function serve(request, env, ctx) {
  const url = new URL(request.url);
  const { pathname, origin } = url;
  const method = request.method;
  const localDev = env.LOCAL_DEV === "true";

  // Allow authenticated Cloudflare Access admin (or local dev) to preview any region via ?preview_region=
  let allowAll = localDev;
  let previewOverride = null;
  const previewParam = url.searchParams.get("preview_region");
  if (previewParam && isRegion(previewParam)) {
    if (localDev || await canAccessAdmin(request, env)) {
      allowAll = true;
      previewOverride = previewParam;
    }
  }

  const allowed = allowedRegionsForRequest(request, { allowAll });
  const state = previewOverride
    ? { region: previewOverride, confirmed: true }
    : resolveRegion(request, { allowAll });

  if ((pathname === "/" || pathname === "/index.html") && ["GET", "HEAD"].includes(method)) {
    // Fetch the full template even for conditional requests and HEAD so validators
    // from the unlocalized static asset cannot bypass rewriting.
    const asset = await env.ASSETS.fetch(new Request(origin + "/index.html"));
    if (!asset.ok) return asset;
    const rendered = renderHome(asset, state, origin, allowed);
    if (method === "HEAD") {
      await rendered.body.cancel();
      return privateResponse(null, { headers: rendered.headers });
    }
    return rendered;
  }
  if (pathname === "/api/regions" && method === "GET") {
    return privateResponse(JSON.stringify(publicRegionsFor(allowed)), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" }
    });
  }
  if (pathname === "/api/region" && method === "POST") {
    const input = await readJson(request);
    if (!isRegion(input?.region)) return json({ error: "Invalid region" }, 400);
    if (!canSelectRegion(request, input.region, { allowAll })) {
      return json({ error: "Region not available" }, 403);
    }
    const response = json({ region: input.region });
    const options = "; Path=/; Max-Age=31536000; SameSite=Lax; Secure; HttpOnly";
    response.headers.append("Set-Cookie", "pm_region=" + input.region + options);
    response.headers.append("Set-Cookie", "pm_region_confirmed=1" + options);
    return response;
  }
  if (pathname === "/api/inquiries" && method === "POST") {
    return createInquiry(request, env, ctx, state.region, allowed);
  }
  const decodedPath = safeDecode(pathname);
  if (decodedPath === null) return json({ error: "Invalid path" }, 400);
  if (pathname.startsWith("/admin") || pathname.startsWith("/api/admin") ||
      /^\/+_admin(?:\/|$)/i.test(decodedPath)) {
    // Keep the dashboard template inaccessible through its static URL.
    if (!await canAccessAdmin(request, env)) return json({ error: "Access required" }, 403);
    if (pathname.startsWith("/api/admin")) {
      if (!hasSameOrigin(request)) return json({ error: "CSRF check failed" }, 403);
      if (pathname.startsWith("/api/admin/leads") || pathname.startsWith("/api/admin/suppressions")) {
        return crmApi(request, env, pathname);
      }
      if (pathname.startsWith("/api/admin/automation") || pathname.startsWith("/api/admin/notifications")) {
        return automationApi(request, env, pathname);
      }
      if (pathname.startsWith("/api/admin/messages") || pathname.startsWith("/api/admin/discovery") ||
          pathname.startsWith("/api/admin/enrichment")) {
        return communicationsApi(request, env, pathname);
      }
      return adminApi(request, env, pathname);
    }
    if (!["/admin", "/admin/"].includes(pathname) || method !== "GET") return json({ error: "Not found" }, 404);
    const page = await env.ASSETS.fetch(new Request(origin + "/_admin/dashboard.html"));
    const response = privateResponse(page.body, { status: page.status, headers: page.headers });
    response.headers.set("x-robots-tag", "noindex, nofollow");
    return response;
  }
  if (pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await serve(request, env, ctx);
    } catch (error) {
      console.error("Studio request failed", error.name);
      return json({ error: "Service unavailable" }, 503);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([runAutomationBatch(env, { trigger: "cron" }), retryPendingAndFailedNotifications(env)]));
  }
};
