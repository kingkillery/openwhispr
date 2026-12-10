"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { redactStderr } = require("./desktopActionClient");

const DEFAULT_BUN_PATH =
  process.env.OPENWHISPR_PK_SUITE_BUN_PATH ||
  path.join(process.env.USERPROFILE || "C:\\Users\\prest", ".bun", "bin", "bun.exe");
const DEFAULT_OMPK_ROOT =
  process.env.OPENWHISPR_OMPK_ROOT || "C:\\dev\\Infra\\oh-my-pk";
// External Bun cannot open Electron's virtual app.asar filesystem.
const DEFAULT_SIDECAR_ENTRY = path.join(__dirname, "ompkModelSidecar.ts")
  .replace(/([/\\])app\.asar([/\\])/, "$1app.asar.unpacked$2");

class OmpkSidecarClient {
  constructor(options = {}) {
    this.bunPath = options.bunPath || DEFAULT_BUN_PATH;
    this.ompkRoot = options.ompkRoot || DEFAULT_OMPK_ROOT;
    this.sidecarEntry = options.sidecarEntry || DEFAULT_SIDECAR_ENTRY;
    this.logger = options.logger || console;
    // Capture spawn environment at construction (before Electron loads BYOK secrets)
    // and reuse this snapshot across spawns and respawns.
    this._spawnEnv = Object.freeze({
      ...(options.env || process.env),
      TE_DISABLE: "1",
      OPENWHISPR_OMPK_ROOT: this.ompkRoot,
    });
    this._proc = null;
    this._rl = null;
    this._pending = new Map();
    this._nextId = 1;
    this._disposed = false;
    this._warmupPromise = null;
  }

  getConfigStatus() {
    const bunExists = path.isAbsolute(this.bunPath) && fs.existsSync(this.bunPath);
    const entryExists = path.isAbsolute(this.sidecarEntry) && fs.existsSync(this.sidecarEntry);
    const ompkExists = path.isAbsolute(this.ompkRoot) && fs.existsSync(this.ompkRoot);
    return {
      ready: bunExists && entryExists && ompkExists,
      bunPath: this.bunPath,
      sidecarEntry: this.sidecarEntry,
      ompkRoot: this.ompkRoot,
      missing: [
        !bunExists ? "bun.exe" : null,
        !entryExists ? "ompkModelSidecar.ts" : null,
        !ompkExists ? "oh-my-pk" : null,
      ].filter(Boolean),
    };
  }

  _ensureRunning() {
    if (this._disposed) {
      throw new Error("OmpkSidecarClient has been disposed");
    }
    if (
      this._proc &&
      !this._proc.killed &&
      this._proc.exitCode === null &&
      this._proc.stdin &&
      !this._proc.stdin.destroyed &&
      this._proc.stdin.writable
    ) {
      return this._proc;
    }

    const status = this.getConfigStatus();
    if (!status.ready) {
      throw new Error(`OMPK model sidecar not configured: missing ${status.missing.join(", ")}`);
    }

    const child = spawn(this.bunPath, ["run", this.sidecarEntry], {
      cwd: this.ompkRoot,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...this._spawnEnv },
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      this._pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || msg.error.code || "Sidecar error"));
      } else {
        entry.resolve(msg.result);
      }
    });

    child.stderr.on("data", (chunk) => {
      const safe = redactStderr(chunk.toString("utf8"));
      if (safe.trim()) {
        this.logger.warn?.("[ompk-sidecar]", safe.trim());
      }
    });

    const failAll = (reason) => {
      if (this._proc === child) {
        this._proc = null;
        this._rl = null;
        this._warmupPromise = null;
      }
      for (const [id, entry] of this._pending.entries()) {
        if (entry.child !== child) continue;
        this._pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
    };

    rl.on("close", () => {
      const reason =
        child.exitCode !== null
          ? `OMPK sidecar exited (code ${child.exitCode})`
          : "OMPK sidecar stdout closed (EOF)";
      failAll(reason);
    });
    child.on("exit", (code, sig) =>
      failAll(`OMPK sidecar exited (code ${code ?? "null"}${sig ? `, signal ${sig}` : ""})`)
    );
    child.stdin.on("error", (err) => {
      failAll(`OMPK sidecar input failed: ${err.message}`);
      try {
        child.kill();
      } catch {
        // ignore
      }
    });
    child.on("error", (err) => failAll(`OMPK sidecar error: ${err.message}`));

    this._proc = child;
    this._rl = rl;
    return child;
  }

  _sendCancel(child, id, reason = "aborted") {
    if (!child || child.killed || child.exitCode !== null) return false;
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
    try {
      child.stdin.write(`${JSON.stringify({ method: "cancel", params: { id, reason } })}\n`);
      return true;
    } catch {
      return false;
    }
  }

  request(method, params = {}, { timeoutMs = 25000, signal } = {}) {
    if (signal?.aborted) return Promise.reject(new Error("OMPK sidecar request aborted"));
    let child;
    try {
      child = this._ensureRunning();
    } catch (err) {
      return Promise.reject(err);
    }
    const id = this._nextId++;

    return new Promise((resolve, reject) => {
      const cancelPending = (reason, errorMessage) => {
        const entry = this._pending.get(id);
        if (!entry) return;
        this._pending.delete(id);
        clearTimeout(entry.timer);
        this._sendCancel(child, id, reason);
        entry.reject(new Error(errorMessage));
      };

      const timer = setTimeout(() => {
        cancelPending(
          "timeout",
          `OMPK sidecar request "${method}" timed out after ${timeoutMs}ms`
        );
      }, timeoutMs);

      const onAbort = () => {
        const reason =
          typeof signal?.reason === "string" && signal.reason.trim()
            ? signal.reason.trim()
            : signal?.reason instanceof Error && signal.reason.message
              ? signal.reason.message
              : "aborted";
        cancelPending(reason, "OMPK sidecar request aborted");
      };

      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(new Error("OMPK sidecar request aborted"));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this._pending.set(id, {
        child,
        timer,
        resolve: (val) => {
          signal?.removeEventListener?.("abort", onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener?.("abort", onAbort);
          reject(err);
        },
      });

      if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        const entry = this._pending.get(id);
        if (entry) {
          this._pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(new Error("OMPK sidecar stdin is closed"));
        }
        return;
      }

      try {
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (err) {
        const entry = this._pending.get(id);
        if (entry) {
          this._pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(new Error(`OMPK sidecar write failed: ${err.message}`));
        }
      }
    });
  }

  warmup() {
    if (!this._warmupPromise) {
      const pending = this.ping({ timeoutMs: 15000 }).catch((err) => {
        if (this._warmupPromise === pending) this._warmupPromise = null;
        throw err;
      });
      this._warmupPromise = pending;
    }
    return this._warmupPromise;
  }

  async ping(options = {}) {
    return this.request("ping", {}, { timeoutMs: 15000, ...options });
  }

  async listModels(options = {}) {
    return this.request("list_models", {}, { timeoutMs: 15000, ...options });
  }

  async refreshModels(options = {}) {
    return this.request("refresh_models", {}, { timeoutMs: 15000, ...options });
  }

  async planDesktopAction({ utterance, model, signal, timeoutMs = 30000 } = {}) {
    return this.request(
      "plan_desktop_action",
      { utterance, model },
      { timeoutMs, signal }
    );
  }

  async dispose() {
    this._disposed = true;
    this._warmupPromise = null;
    const child = this._proc;
    this._proc = null;
    const rl = this._rl;
    this._rl = null;
    for (const [id, entry] of this._pending.entries()) {
      this._pending.delete(id);
      clearTimeout(entry.timer);
      this._sendCancel(entry.child, id, "disposed");
      entry.reject(new Error("OmpkSidecarClient disposed"));
    }
    if (rl) {
      rl.close();
    }
    if (child && !child.killed) {
      try {
        child.stdin.end();
        child.kill();
      } catch {
        // ignore
      }
    }
  }
}

module.exports = {
  OmpkSidecarClient,
};
