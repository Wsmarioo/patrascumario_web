function decode(value) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
}

export async function canAccessAdmin(request, env) {
  if (env.LOCAL_DEV === "true" && env.REQUIRE_CF_ACCESS === "false") {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(request.url).hostname);
  }
  const headerEmail = request.headers.get("Cf-Access-Authenticated-User-Email")?.toLowerCase();
  const issuer = env.CF_ACCESS_ISSUER?.replace(/\/+$/, "");
  const audience = env.CF_ACCESS_AUD;
  if (!/^https:\/\/[a-z\d-]+\.cloudflareaccess\.com$/.test(issuer || "") || !audience) return false;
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
    const email = typeof claims.email === "string" ? claims.email.toLowerCase() : "";
    const now = Math.floor(Date.now() / 1000);
    if (alg !== "RS256" || claims.iss !== issuer || !Array.isArray(claims.aud) ||
        !claims.aud.includes(audience) || !Number.isFinite(claims.exp) || claims.exp <= now ||
        claims.nbf > now || !email || (headerEmail && headerEmail !== email) ||
        (env.ADMIN_EMAIL && email !== env.ADMIN_EMAIL.trim().toLowerCase())) return false;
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
