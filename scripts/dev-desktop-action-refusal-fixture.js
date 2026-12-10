#!/usr/bin/env node
"use strict";

/**
 * Isolated dev Electron bootstrap for the controlled desktop-action logging-refusal check.
 *
 * Launches a test-owned dev Electron instance reusing an already-running Vite dev server
 * (default http://127.0.0.1:5183) with:
 *   - an isolated temporary Chromium/Electron userData profile (--user-data-dir)
 *   - an isolated temporary pk-suite ledger path (PK_DESKTOP_ACTIONS_LEDGER_PATH)
 *   - an invalid Board endpoint rejected locally as `not_logged` (PK_BOARD_URL=invalid-endpoint)
 *
 * Run serially after stopping the normal dev Electron main process (keep `npm run dev:renderer`
 * running) so global hotkeys, the auth bridge port (5199), and `~/.openwhispr/cli-bridge.json`
 * do not collide with the normal dev instance.
 *
 * Requires the dev-only main.js seam:
 *   1. `configureChannelUserDataPath()` respects `--user-data-dir`
 *   2. `new DesktopActionClient({ extraEnv })` forwards `PK_BOARD_URL` and
 *      `PK_DESKTOP_ACTIONS_LEDGER_PATH` only when `!app.isPackaged && APP_CHANNEL === "development"`.
 */

const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const APP_DIR = path.resolve(__dirname, "..");
const DEFAULT_DEV_SERVER_PORT = 5183;
const REFUSAL_BOARD_URL = "invalid-endpoint";
const TEMP_PREFIX = "openwhispr-refusal-fixture-";

const STRIPPED_ENV_KEYS = Object.freeze([
  "ELECTRON_RUN_AS_NODE",
  "BOARD_URL",
  "BOARD_TOKEN",
  "BOARD_PROFILE",
  "PK_BOARD_TOKEN",
  "AGENT_BOARD_TOKEN",
  "PK_BOARD_URL",
  "PK_DESKTOP_ACTIONS_LEDGER_PATH",
]);

function parseDevServerPort(rawValue, fallback = DEFAULT_DEV_SERVER_PORT) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return fallback;
  }
  const parsed = Number(String(rawValue).trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid dev server port: ${String(rawValue)}`);
  }
  return parsed;
}

function parseCliArgs(argv, env = process.env) {
  const defaultPort = parseDevServerPort(
    env.OPENWHISPR_DEV_SERVER_PORT || env.VITE_DEV_SERVER_PORT,
    DEFAULT_DEV_SERVER_PORT
  );
  let devServerPort = defaultPort;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--dev-server-port") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--dev-server-port requires a numeric port");
      }
      devServerPort = parseDevServerPort(next);
      i += 1;
    } else if (arg.startsWith("--dev-server-port=")) {
      devServerPort = parseDevServerPort(arg.slice("--dev-server-port=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { devServerPort, help };
}

function isSafeFixtureCleanupPath(targetPath, tmpRoot = os.tmpdir()) {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    return false;
  }
  const resolvedRoot = path.resolve(tmpRoot);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  // Must be a direct child of tmpRoot starting with TEMP_PREFIX.
  if (rel.includes(path.sep) || rel.includes("/")) {
    return false;
  }
  return path.basename(resolvedTarget).startsWith(TEMP_PREFIX);
}

function createIsolatedFixturePaths(tmpRoot = os.tmpdir()) {
  const resolvedRoot = path.resolve(tmpRoot);
  const rootDir = fs.mkdtempSync(path.join(resolvedRoot, TEMP_PREFIX));
  const userDataDir = path.join(rootDir, "user-data");
  const ledgerPath = path.join(rootDir, "desktop-actions-ledger.json");
  fs.mkdirSync(userDataDir, { recursive: true });
  return { rootDir, userDataDir, ledgerPath };
}

function cleanupFixtureDir(rootDir, tmpRoot = os.tmpdir()) {
  if (!isSafeFixtureCleanupPath(rootDir, tmpRoot)) {
    return { removed: false, reason: "unsafe_path_refused" };
  }
  if (!fs.existsSync(rootDir)) {
    return { removed: true, reason: "already_absent" };
  }
  fs.rmSync(rootDir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 150,
  });
  return { removed: !fs.existsSync(rootDir) };
}

function buildFixtureElectronArgs({ appDir = APP_DIR, userDataDir }) {
  if (typeof userDataDir !== "string" || !userDataDir.trim()) {
    throw new Error("userDataDir is required");
  }
  return [`--user-data-dir=${path.resolve(userDataDir)}`, path.resolve(appDir), "--dev"];
}

function buildFixtureEnv(baseEnv, { ledgerPath, devServerPort = DEFAULT_DEV_SERVER_PORT }) {
  if (typeof ledgerPath !== "string" || !ledgerPath.trim()) {
    throw new Error("ledgerPath is required");
  }
  const env = { ...baseEnv };
  for (const key of STRIPPED_ENV_KEYS) {
    delete env[key];
  }
  env.NODE_ENV = "development";
  env.OPENWHISPR_CHANNEL = "development";
  env.OPENWHISPR_DEV_SERVER_PORT = String(parseDevServerPort(devServerPort));
  env.PK_BOARD_URL = REFUSAL_BOARD_URL;
  env.PK_DESKTOP_ACTIONS_LEDGER_PATH = path.resolve(ledgerPath);
  return env;
}

function checkMainSeam(mainSource) {
  const missing = [];
  const source = String(mainSource || "");

  const userDataFnMatch = source.match(
    /function\s+configureChannelUserDataPath\s*\(\)\s*\{[\s\S]*?\n\}/
  );
  const userDataFn = userDataFnMatch ? userDataFnMatch[0] : "";
  if (!/hasSwitch\s*\??\.\s*\(\s*["']user-data-dir["']\s*\)|hasSwitch\s*\(\s*["']user-data-dir["']\s*\)/.test(userDataFn)) {
    missing.push("configureChannelUserDataPath must respect --user-data-dir");
  }

  const hasBoardUrlSeam =
    source.includes("PK_BOARD_URL") &&
    source.includes("PK_DESKTOP_ACTIONS_LEDGER_PATH") &&
    /new\s+DesktopActionClient\s*\(\s*[^)\s]/.test(source);
  if (!hasBoardUrlSeam) {
    missing.push(
      "main.js must pass dev-only extraEnv (PK_BOARD_URL, PK_DESKTOP_ACTIONS_LEDGER_PATH) to new DesktopActionClient(...)"
    );
  }

  return { ok: missing.length === 0, missing };
}

function probeDevServer(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/",
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 400);
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

function resolveElectronBinary() {
  return require("electron");
}

function printUsage() {
  console.log(
    "Usage: node scripts/dev-desktop-action-refusal-fixture.js [--dev-server-port <port>]"
  );
  console.log(
    "Launches an isolated dev Electron instance with PK_BOARD_URL=invalid-endpoint and a temporary profile/ledger."
  );
  console.log(
    "Run serially after stopping the normal dev Electron main process while keeping `npm run dev:renderer` up."
  );
}

async function runCli(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseCliArgs(argv, process.env);
  } catch (err) {
    console.error(`[refusal-fixture] ${err.message}`);
    printUsage();
    process.exitCode = 1;
    return;
  }

  if (parsed.help) {
    printUsage();
    return;
  }

  const mainSource = fs.readFileSync(path.join(APP_DIR, "main.js"), "utf8");
  const seam = checkMainSeam(mainSource);
  if (!seam.ok) {
    console.error(
      "[refusal-fixture] Refusing to launch: required dev-only isolation seam is missing in main.js:"
    );
    for (const item of seam.missing) {
      console.error(`[refusal-fixture]   - ${item}`);
    }
    process.exitCode = 1;
    return;
  }

  const rendererUp = await probeDevServer(parsed.devServerPort);
  if (!rendererUp) {
    console.error(
      `[refusal-fixture] Vite dev renderer not reachable on http://127.0.0.1:${parsed.devServerPort}/. Start \`npm run dev:renderer\` first and re-run.`
    );
    process.exitCode = 1;
    return;
  }

  const fixture = createIsolatedFixturePaths();
  const electronPath = resolveElectronBinary();
  const electronArgs = buildFixtureElectronArgs({
    appDir: APP_DIR,
    userDataDir: fixture.userDataDir,
  });
  const childEnv = buildFixtureEnv(process.env, {
    ledgerPath: fixture.ledgerPath,
    devServerPort: parsed.devServerPort,
  });

  console.log(`[refusal-fixture] Isolated temp dir: ${path.basename(fixture.rootDir)}`);
  console.log(`[refusal-fixture] Dev renderer port: ${parsed.devServerPort}`);
  console.log(
    `[refusal-fixture] Injected bridge env: PK_BOARD_URL=${REFUSAL_BOARD_URL}, PK_DESKTOP_ACTIONS_LEDGER_PATH=<temp-ledger>`
  );
  console.log(
    "[refusal-fixture] Note: run serially after stopping the normal dev Electron main process."
  );

  let cleanedUp = false;
  let childExited = false;

  const finalizeCleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      const result = cleanupFixtureDir(fixture.rootDir);
      console.log(
        `[refusal-fixture] Temp cleanup: ${result.removed ? "removed" : result.reason || "incomplete"}`
      );
    } catch (err) {
      console.error(`[refusal-fixture] Temp cleanup warning: ${err.message}`);
    }
  };

  const child = spawn(electronPath, electronArgs, {
    cwd: APP_DIR,
    env: childEnv,
    stdio: "inherit",
    shell: false,
    windowsHide: true,
  });

  const terminateChild = (signalName) => {
    console.log(`[refusal-fixture] Received ${signalName}; stopping fixture Electron process...`);
    if (!childExited && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
  };

  const onSigInt = () => terminateChild("SIGINT");
  const onSigTerm = () => terminateChild("SIGTERM");
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  child.on("error", (err) => {
    childExited = true;
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    console.error(`[refusal-fixture] Failed to launch Electron: ${err.message}`);
    finalizeCleanup();
    process.exitCode = 1;
  });

  child.on("close", (code, signal) => {
    childExited = true;
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    console.log(
      `[refusal-fixture] Electron exited (code=${code === null ? "null" : code}${signal ? `, signal=${signal}` : ""})`
    );
    finalizeCleanup();
    if (typeof code === "number" && code !== 0) {
      process.exitCode = code;
    }
  });
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error(`[refusal-fixture] Fatal error: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  APP_DIR,
  DEFAULT_DEV_SERVER_PORT,
  REFUSAL_BOARD_URL,
  STRIPPED_ENV_KEYS,
  TEMP_PREFIX,
  buildFixtureElectronArgs,
  buildFixtureEnv,
  checkMainSeam,
  cleanupFixtureDir,
  createIsolatedFixturePaths,
  isSafeFixtureCleanupPath,
  parseCliArgs,
  parseDevServerPort,
  probeDevServer,
};
