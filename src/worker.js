export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/geo") {
      return new Response(JSON.stringify({ country: request.cf?.country || "US" }), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store"
        }
      });
    }
    return env.ASSETS.fetch(request);
  }
};
