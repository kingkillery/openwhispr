"use strict";

const fs = require("fs");
const path = require("path");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { DESKTOP_ACTION_TOOL_NAME } = require("./desktopActionSchema");

const DEFAULT_BUN_PATH =
  process.env.OPENWHISPR_PK_SUITE_BUN_PATH ||
  path.join(process.env.USERPROFILE || "C:\\Users\\prest", ".bun", "bin", "bun.exe");
const DEFAULT_SUITE_CWD =
  process.env.OPENWHISPR_PK_SUITE_DIR || "C:\\dev\\Infra\\pk-suite";
const DEFAULT_SUITE_ENTRY = path.join(DEFAULT_SUITE_CWD, "src", "desktop-actions", "server.ts");

const MAX_RESPONSE_BYTES = 32 * 1024;
const STDERR_REDACT_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._-]+/gi,
  /agent-[a-z0-9-]+/gi,
  /token["']?\s*[:=]\s*["']?[^"'\s,}]+/gi,
];

function redactStderr(text) {
  let out = String(text || "").slice(0, 1024);
  for (const re of STDERR_REDACT_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

function buildMinimalEnv(extraEnv = {}) {
  const env = {
    SYSTEMROOT: process.env.SYSTEMROOT || "C:\\Windows",
    WINDIR: process.env.WINDIR || "C:\\Windows",
    COMSPEC: process.env.COMSPEC || "C:\\Windows\\System32\\cmd.exe",
    USERPROFILE: process.env.USERPROFILE || "",
    HOMEDRIVE: process.env.HOMEDRIVE || "C:",
    HOMEPATH: process.env.HOMEPATH || "",
    TEMP: process.env.TEMP || process.env.TMP || "",
    TMP: process.env.TMP || process.env.TEMP || "",
    APPDATA: process.env.APPDATA || "",
    LOCALAPPDATA: process.env.LOCALAPPDATA || "",
    PATH: process.env.PATH || "",
  };
  if (process.env.BOARD_URL) env.BOARD_URL = process.env.BOARD_URL;
  if (process.env.BOARD_TOKEN) env.BOARD_TOKEN = process.env.BOARD_TOKEN;
  if (process.env.BOARD_PROFILE) env.BOARD_PROFILE = process.env.BOARD_PROFILE;
  return { ...env, ...extraEnv };
}

class DesktopActionClient {
  constructor(options = {}) {
    this.bunPath = options.bunPath || DEFAULT_BUN_PATH;
    this.suiteCwd = options.suiteCwd || DEFAULT_SUITE_CWD;
    this.suiteEntry = options.suiteEntry || DEFAULT_SUITE_ENTRY;
    this.extraEnv = options.extraEnv || {};
    this.logger = options.logger || console;
    this._client = null;
    this._transport = null;
    this._connecting = null;
    this._disposed = false;
  }

  getConfigStatus() {
    const bunExists = path.isAbsolute(this.bunPath) && fs.existsSync(this.bunPath);
    const entryExists = path.isAbsolute(this.suiteEntry) && fs.existsSync(this.suiteEntry);
    const cwdExists = path.isAbsolute(this.suiteCwd) && fs.existsSync(this.suiteCwd);
    return {
      ready: bunExists && entryExists && cwdExists,
      bunPath: this.bunPath,
      suiteEntry: this.suiteEntry,
      suiteCwd: this.suiteCwd,
      missing: [
        !bunExists ? "bun.exe" : null,
        !entryExists ? "pk-suite desktop-actions server" : null,
        !cwdExists ? "pk-suite directory" : null,
      ].filter(Boolean),
    };
  }

  async _ensureConnected() {
    if (this._disposed) {
      throw new Error("DesktopActionClient has been disposed");
    }
    if (this._client) return this._client;
    if (this._connecting) return this._connecting;

    this._connecting = (async () => {
      const status = this.getConfigStatus();
      if (!status.ready) {
        throw new Error(`pk-suite desktop-actions bridge not configured: missing ${status.missing.join(", ")}`);
      }


      const transport = new StdioClientTransport({
        command: this.bunPath,
        args: ["run", this.suiteEntry],
        cwd: this.suiteCwd,
        env: buildMinimalEnv(this.extraEnv),
        stderr: "pipe",
      });

      if (transport.stderr) {
        transport.stderr.on("data", (chunk) => {
          const safe = redactStderr(chunk.toString("utf8"));
          if (safe.trim()) {
            this.logger.warn?.("[desktop-action-bridge]", safe.trim());
          }
        });
      }

      const client = new Client(
        { name: "openwhispr-desktop-actions", version: "1.0.0" },
        { capabilities: {} }
      );

      transport.onclose = () => {
        if (this._transport === transport) {
          this._client = null;
          this._transport = null;
        }
      };

      await client.connect(transport);
      this._client = client;
      this._transport = transport;
      return client;
    })();

    try {
      return await this._connecting;
    } finally {
      this._connecting = null;
    }
  }

  /**
   * Sends a single versioned envelope to the private pk-suite stdio server.
   * Never retries on unexpected child exit or transport loss.
   */
  async callEnvelope(envelope, { timeoutMs = 15000, signal } = {}) {
    const client = await this._ensureConnected();
    const res = await client.callTool(
      {
        name: DESKTOP_ACTION_TOOL_NAME,
        arguments: envelope,
      },
      undefined,
      { timeout: timeoutMs, signal }
    );

    const textBlock = Array.isArray(res?.content)
      ? res.content.find((c) => c && c.type === "text" && typeof c.text === "string")
      : null;
    if (!textBlock) {
      throw new Error("Desktop action bridge returned an empty response");
    }
    if (Buffer.byteLength(textBlock.text, "utf8") > MAX_RESPONSE_BYTES) {
      throw new Error("Desktop action bridge response exceeded size cap");
    }
    const parsed = JSON.parse(textBlock.text);
    if (res.isError) {
      const err = new Error(parsed?.error || parsed?.code || "Desktop action bridge error");
      err.bridgeResult = parsed;
      throw err;
    }
    return parsed;
  }

  async dispose() {
    this._disposed = true;
    const client = this._client;
    const transport = this._transport;
    this._client = null;
    this._transport = null;
    try {
      if (client) await client.close();
    } catch {
      // ignore
    }
    try {
      if (transport) await transport.close();
    } catch {
      // ignore
    }
  }
}

module.exports = {
  DesktopActionClient,
  redactStderr,
  buildMinimalEnv,
};
