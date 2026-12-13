// Start a throwaway review instance without loading the checkout's secrets or production config.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Keep the documented loopback address fixed. Never direct the reviewer to another app.
const host = "127.0.0.1";
const port = 8787;
const probe = createServer();
try {
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(port, host, resolve);
  });
  await new Promise(resolve => probe.close(resolve));
} catch (error) {
  if (error.code !== "EADDRINUSE") throw error;
  console.error(`Review stopped. Port ${port} is already in use. Close the other local server and try again.`);
  process.exit(1);
}

const wrangler = resolve("node_modules/wrangler/bin/wrangler.js");
const config = JSON.parse(readFileSync("wrangler.local.json", "utf8"));
const work = mkdtempSync(join(tmpdir(), "studio-review-"));
const env = { HOME: work, XDG_CONFIG_HOME: work, CI: "true", WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false" };
for (const key of ["PATH", "SystemRoot", "TEMP", "TMP"]) if (process.env[key]) env[key] = process.env[key];
function run(...args) {
  const result = spawnSync(process.execPath, [wrangler, ...args, "--local", "--persist-to", "state"],
    { cwd: work, env, stdio: ["pipe", "inherit", "inherit"], input: "y\n" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 130;
}
process.on("SIGINT", () => {}); // Let Wrangler exit before disposing its files.
try {
  for (const name of ["src", "public", "migrations", "scripts/test_worker.mjs", "scripts/review_worker.mjs"]) {
    cpSync(name, join(work, name), {recursive:true});
  }
  config.main = "scripts/review_worker.mjs";
  config.vars.ENABLE_PROVIDER_DELIVERY = "false";
  writeFileSync(join(work, "wrangler.jsonc"), JSON.stringify(config));
  for (const path of ["public/index.html", "public/_admin/dashboard.html"]) {
    const file = join(work, path);
    writeFileSync(file, readFileSync(file, "utf8").replace(/<link[^>]+https:\/\/fonts\.[^>]+>/g, ""));
  }
  run("d1", "migrations", "apply", "DB");
  if (process.exitCode) throw new Error("Local migration failed");
  console.log("Wait for Wrangler’s Ready line before opening the review. The first inquiry confirmation is deliberately lost.");
  run("dev", "--ip", host, "--port", String(port));
} finally {
  rmSync(work, {recursive:true, force:true, maxRetries:3});
}
