import testWorker from "./test_worker.mjs";

// Only loaded by the disposable rehearsal. Simulate losing the first successful response.
let dropFirst = true;
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!["127.0.0.1", "localhost"].includes(url.hostname) || env.RUNTIME_ENV !== "local") {
      return new Response("Local review only", {status:403});
    }
    const result = await testWorker.fetch(request, env, ctx);
    if (dropFirst && url.pathname === "/api/inquiries" && result.status === 201) {
      dropFirst = false;
      return Response.json({error:"Simulated lost confirmation"}, {status:503});
    }
    return result;
  }
};
