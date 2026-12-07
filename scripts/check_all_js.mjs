import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const roots = ["src", "public", "scripts", "tests"];
const files = [];

function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(?:m?js)$/.test(entry.name)) files.push(full);
  }
}

for (const root of roots) walk(root);
files.sort();

if (!files.length) {
  throw new Error("No JS files found to check");
}

for (const file of files) {
  execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
}
console.log(`Checked ${files.length} JS/MJS file(s) successfully.`);
