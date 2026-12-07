import worker from "../src/worker.js";

// The integration isolate has no external transport, regardless of local secret files.
globalThis.fetch = async () => { throw new Error("External fetch disabled in integration Worker"); };
export default {
  fetch(request, env, ctx) {
    if (new URL(request.url).pathname === "/__test_identity") return new Response(env.TEST_RUN_ID);
    return worker.fetch(request, { ...env, LOCAL_DEV:"true", RUNTIME_ENV:"test" }, ctx);
  }
};
