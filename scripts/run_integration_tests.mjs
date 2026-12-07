import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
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
      const res = await fetch(url + "/api/regions");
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

const env = { ...process.env, XDG_CONFIG_HOME: xdgDir, CI: "true" };
const wranglerBin = path.resolve("node_modules/.bin/wrangler");
let devProc;

try {
  execFileSync(wranglerBin, ["d1", "migrations", "apply", "DB", "--local", "--persist-to", persistDir], {
    env,
    input: "y\n",
    stdio: ["pipe", "inherit", "inherit"]
  });

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  devProc = spawn(
    wranglerBin,
    [
      "dev",
      "--ip", "127.0.0.1",
      "--port", String(port),
      "--persist-to", persistDir,
      "--var", "LOCAL_DEV:true",
      "--var", "REQUIRE_CF_ACCESS:false",
      "--show-interactive-dev-session=false"
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] }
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
    env: { ...env, STUDIO_TEST_URL: baseUrl },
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
