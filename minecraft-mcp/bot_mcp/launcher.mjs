/**
 * Provider-agnostic launcher for the local Minecraft Bot MCP server.
 *
 * Reads C:\Python\minecraft-mcp\.env and dispatches to:
 *   - BOT_PROVIDER=yuniko    -> Option A (yuniko-software/minecraft-mcp-server)
 *   - BOT_PROVIDER=companion -> Option B (future survival companion with guard/auto-eat/hide)
 *
 * Keeping this stable entrypoint means mcp_config.json never needs to change
 * when upgrading from Option A to Option B.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");

function loadEnvFile(envPath) {
  const vars = {};
  if (!fs.existsSync(envPath)) return vars;
  const content = fs.readFileSync(envPath, "utf8").replace(/^\uFEFF/, "");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
  }
  return vars;
}

const fileEnv = loadEnvFile(path.join(projectRoot, ".env"));
const env = { ...fileEnv, ...process.env };

const provider = (env.BOT_PROVIDER || "yuniko").toLowerCase();
const host = env.MINECRAFT_HOST || "10.0.1.238";
const port = env.MINECRAFT_PORT || "25565";
const username = env.BOT_USERNAME || "BatyahBot";

function resolveYunikoEntry() {
  const pkgDir = path.join(__dirname, "yuniko", "node_modules", "minecraft-mcp-server");
  const pkgJsonPath = path.join(pkgDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    console.error(
      `[minecraft-bot] yuniko provider is not installed at ${pkgDir}. Run scripts\\setup_local.ps1 first.`
    );
    process.exit(1);
  }
  const wrapperEntry = path.join(__dirname, "yuniko", "entry.mjs");
  if (fs.existsSync(wrapperEntry)) {
    return wrapperEntry;
  }
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  if (typeof pkg.bin === "string") {
    return path.resolve(pkgDir, pkg.bin);
  }
  if (pkg.bin && typeof pkg.bin === "object") {
    const firstBin = Object.values(pkg.bin)[0];
    if (firstBin) return path.resolve(pkgDir, firstBin);
  }
  if (pkg.main) {
    return path.resolve(pkgDir, pkg.main);
  }
  return path.join(pkgDir, "dist", "main.js");
}

function resolveCompanionEntry() {
  const entry = path.join(__dirname, "companion", "src", "index.mjs");
  if (!fs.existsSync(entry)) {
    console.error(
      `[minecraft-bot] Option B companion provider is not implemented yet (${entry}). ` +
        `Set BOT_PROVIDER=yuniko in .env to use Option A.`
    );
    process.exit(1);
  }
  return entry;
}

let entryScript;
if (provider === "yuniko") {
  entryScript = resolveYunikoEntry();
} else if (provider === "companion") {
  entryScript = resolveCompanionEntry();
} else {
  console.error(`[minecraft-bot] Unknown BOT_PROVIDER="${provider}". Expected "yuniko" or "companion".`);
  process.exit(1);
}

const extraArgs = process.argv.slice(2);
const args = [
  entryScript,
  "--host",
  host,
  "--port",
  String(port),
  "--username",
  username,
  ...extraArgs,
];

const child = spawn(process.execPath, args, {
  stdio: "inherit",
  env,
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});
