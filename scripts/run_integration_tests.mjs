import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForReady(url, proc) {
  for (let i = 0; i < 60; i++) {
    if (proc.exitCode !== null) {
      throw new Error(`wrangler dev exited early with code ${proc.exitCode}`);
    }
    try {
      const res = await fetch(url + "/api/regions",{redirect:"error"});
      if (res.ok) return;
    } catch {
      // Server not listening yet.
    }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error("Timed out waiting for wrangler dev");
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-test-"));
const persistDir = path.join(tmpDir, "state");
const xdgDir = path.join(tmpDir, "xdg");
fs.mkdirSync(xdgDir, { recursive: true });

const testId = randomUUID();
const project = process.cwd();
const env = { PATH:process.env.PATH, HOME:tmpDir, XDG_CONFIG_HOME:xdgDir, CI:"true", WRANGLER_SEND_METRICS:"false", CLOUDFLARE_CF_FETCH_ENABLED:"false" };
const wranglerBin = path.join(project,"node_modules/.bin/wrangler");
for (const name of ["src","public","migrations","scripts","tests","package.json"]) {
  fs.cpSync(path.join(project,name),path.join(tmpDir,name),{recursive:true});
}
const config = JSON.parse(fs.readFileSync("wrangler.local.json","utf8"));
config.main = "scripts/test_worker.mjs";
config.vars.TEST_RUN_ID = testId;
fs.writeFileSync(path.join(tmpDir,"wrangler.jsonc"),JSON.stringify(config));
let devProc;

try {
  execFileSync(wranglerBin, ["d1", "migrations", "apply", "DB", "--local", "--persist-to", persistDir], {
    cwd:tmpDir, env,
    input: "y\n",
    stdio: ["pipe", "inherit", "inherit"]
  });

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  fs.writeFileSync(path.join(tmpDir,".integration-target"),JSON.stringify({url:baseUrl,id:testId}),{mode:0o600});
  devProc = spawn(
    wranglerBin,
    [
      "dev", "--local",
      "--ip", "127.0.0.1",
      "--port", String(port),
      "--persist-to", persistDir,
      "--var", "LOCAL_DEV:true",
      "--var", "REQUIRE_CF_ACCESS:false",
      "--var", "NOTIFY_WEBHOOK_URL:",
      "--var", "WEB3FORMS_ACCESS_KEY:",
      "--var", "RATE_LIMIT_SALT:test-isolated-salt",
      "--show-interactive-dev-session=false"
    ],
    { cwd:tmpDir, env, stdio: ["ignore", "pipe", "pipe"] }
  );

  let logs = "";
  devProc.stdout.on("data", chunk => { logs += chunk; });
  devProc.stderr.on("data", chunk => { logs += chunk; });

  try {
    await waitForReady(baseUrl, devProc);
  } catch (err) {
    console.error(logs);
    throw err;
  }

  execFileSync(process.execPath, ["--test", "tests/studio.test.mjs"], {
    cwd: tmpDir,
    env: { ...env, STUDIO_TEST_URL: baseUrl, STUDIO_TEST_ID:testId },
    stdio: "inherit"
  });
} finally {
  if (devProc && devProc.exitCode === null) {
    devProc.kill("SIGTERM");
    await new Promise(r => setTimeout(r, 500));
    if (devProc.exitCode === null) devProc.kill("SIGKILL");
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
