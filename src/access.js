function decode(value) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
}

export async function canAccessAdmin(request, env) {
  if (env.LOCAL_DEV === "true" && env.REQUIRE_CF_ACCESS === "false") {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(request.url).hostname);
  }
  const headerEmail = request.headers.get("Cf-Access-Authenticated-User-Email")?.trim().toLowerCase();
  const issuer = env.CF_ACCESS_ISSUER?.replace(/\/+$/, "");
  const audience = env.CF_ACCESS_AUD;
  const adminEmail = env.ADMIN_EMAIL?.trim().toLowerCase();
  if (!/^https:\/\/[a-z\d-]+\.cloudflareaccess\.com$/.test(issuer || "") || !audience || !adminEmail) return false;
  try {
    const cookie = request.headers.get("Cookie");
    const token = request.headers.get("Cf-Access-Jwt-Assertion") ||
      cookie?.match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1].trim();
    const pieces = token?.split(".");
    if (pieces?.length !== 3) return false;
    const [header, payload, signature] = pieces;
    const decoder = new TextDecoder();
    const { alg, kid } = JSON.parse(decoder.decode(decode(header)));
    const claims = JSON.parse(decoder.decode(decode(payload)));
    const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
    const now = Math.floor(Date.now() / 1000);
    if (alg !== "RS256" || claims.iss !== issuer || !Array.isArray(claims.aud) ||
        !claims.aud.includes(audience) || !Number.isFinite(claims.exp) || claims.exp <= now ||
        (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now)) ||
        !email || (headerEmail && headerEmail !== email) || email !== adminEmail) return false;
    const response = await fetch(issuer + "/cdn-cgi/access/certs", { cf: { cacheTtl: 300 }, signal: AbortSignal.timeout(5000) });
    if (!response.ok) return false;
    const { keys } = await response.json();
    const jwk = keys.find(key => key.kid === kid);
    if (!jwk) return false;
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
    return crypto.subtle.verify(algorithm, key, decode(signature), new TextEncoder().encode(header + "." + payload));
  } catch {
    return false;
  }
}

export function hasSameOrigin(request) {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return true;
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite && !["same-origin", "none"].includes(secFetchSite)) return false;
  const expected = new URL(request.url).origin;
  const origin = request.headers.get("Origin");
  if (origin) return origin === expected;
  const referer = request.headers.get("Referer");
  if (referer) {
    try {
      return new URL(referer).origin === expected;
    } catch {
      return false;
    }
  }
  return !request.headers.get("Cookie");
}
