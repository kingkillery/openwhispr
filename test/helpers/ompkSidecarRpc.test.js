"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { OmpkSidecarClient } = require("../../src/helpers/ompkSidecarClient");

const DEFAULT_BUN_PATH =
  process.env.OPENWHISPR_PK_SUITE_BUN_PATH ||
  path.join(process.env.USERPROFILE || "C:\\Users\\prest", ".bun", "bin", "bun.exe");
const REAL_SIDECAR_ENTRY = path.resolve(__dirname, "../../src/helpers/ompkModelSidecar.ts");

async function removeDirWithRetries(dir) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 19 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(err?.code)) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

function createConcurrentFakeSidecarFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ompk-sidecar-rpc-test-"));
  const eventsPath = path.join(tmpDir, "events.ndjson");
  const entryPath = path.join(tmpDir, "fakeSidecar.js");
  const runnerPath = path.join(tmpDir, "run");

  fs.writeFileSync(runnerPath, '"use strict";\nrequire(process.argv[2]);\n', "utf8");

  const sidecarSource = `
"use strict";
const fs = require("fs");
const readline = require("readline");

const eventsPath = process.env.FAKE_SIDECAR_EVENTS_PATH;
const pendingAbortable = new Map();
const waitingForCancel = [];

function record(evt) {
  fs.appendFileSync(eventsPath, JSON.stringify({ pid: process.pid, ...evt }) + "\\n", "utf8");
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  record(msg);

  if (msg.method === "cancel") {
    const targetId = msg.params && msg.params.id;
    if (pendingAbortable.has(targetId)) {
      pendingAbortable.delete(targetId);
      send({
        id: targetId,
        error: {
          code: "cancelled",
          message: (msg.params && msg.params.reason) || "cancelled",
        },
      });
      record({ kind: "cancelled_inflight", targetId });
      while (waitingForCancel.length > 0) {
        const release = waitingForCancel.shift();
        release();
      }
    }
    return;
  }

  if (msg.method === "ping") {
    send({ id: msg.id, result: { ok: true, pid: process.pid, modelCount: 2 } });
    return;
  }

  if (msg.method === "plan_desktop_action") {
    const utterance = msg.params && msg.params.utterance;
    if (utterance === "__SLOW_ABORT__") {
      pendingAbortable.set(msg.id, true);
      return;
    }
    if (utterance === "__CONCURRENT_OK__") {
      const complete = () => {
        send({
          id: msg.id,
          result: {
            ok: true,
            pid: process.pid,
            model: msg.params && msg.params.model ? msg.params.model : "anthropic/claude-sonnet-4-5",
            proposal: { kind: "device_status", device: "pk" },
          },
        });
      };
      // Complete after the concurrent sibling cancel arrives (or bounded fallback timer)
      const fallback = setTimeout(complete, 250);
      waitingForCancel.push(() => {
        clearTimeout(fallback);
        setTimeout(complete, 20);
      });
      return;
    }
    send({
      id: msg.id,
      result: {
        ok: true,
        pid: process.pid,
        proposal: { kind: "open_page", page: "agent_board" },
      },
    });
    return;
  }

  send({ id: msg.id, error: { code: "method_not_found", message: "Unknown method" } });
});

rl.on("close", () => {
  process.exit(0);
});
`;
  fs.writeFileSync(entryPath, sidecarSource, "utf8");

  return {
    tmpDir,
    bunPath: process.execPath,
    ompkRoot: tmpDir,
    sidecarEntry: entryPath,
    eventsPath,
    readEvents() {
      if (!fs.existsSync(eventsPath)) return [];
      return fs
        .readFileSync(eventsPath, "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    cleanup: () => removeDirWithRetries(tmpDir),
  };
}

function createSyntheticOmpkRootFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ompk-real-sidecar-root-"));
  const eventsPath = path.join(tmpDir, "events.ndjson");

  const authDir = path.join(tmpDir, "packages/coding-agent/src/session");
  const registryDir = path.join(tmpDir, "packages/coding-agent/src/config");
  const aiDir = path.join(tmpDir, "packages/ai/src");
  fs.mkdirSync(authDir, { recursive: true });
  fs.mkdirSync(registryDir, { recursive: true });
  fs.mkdirSync(aiDir, { recursive: true });

  fs.writeFileSync(
    path.join(authDir, "auth-broker-config.ts"),
    `
export async function discoverAuthStorage() {
  return {
    async reload() {},
    close() {},
  };
}
`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(registryDir, "model-registry.ts"),
    `
import * as fs from "node:fs";

const EVENTS_PATH = process.env.SYNTHETIC_OMPK_EVENTS_PATH!;

function record(evt: Record<string, unknown>) {
  fs.appendFileSync(EVENTS_PATH, JSON.stringify({ pid: process.pid, ...evt }) + "\\n", "utf8");
}

export class ModelRegistry {
  private models = [
    {
      provider: "meta-muse-code",
      id: "muse-1",
      name: "Muse 1",
      api: "openai-responses",
      reasoning: true,
      contextWindow: 128000,
    },
    {
      provider: "anthropic",
      id: "claude-no-tools",
      name: "Claude No Tools",
      api: "anthropic-messages",
      supportsTools: false,
      reasoning: false,
      contextWindow: 100000,
    },
    {
      provider: "anthropic",
      id: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      api: "anthropic-messages",
      reasoning: true,
      contextWindow: 200000,
    },
  ];

  getAvailable() {
    return this.models;
  }

  async refresh(_mode: "offline") {
    record({ kind: "refresh" });
  }

  async getApiKey(model: { provider: string; id: string }) {
    record({ kind: "getApiKey", model: \`\${model.provider}/\${model.id}\` });
    return "synthetic-test-key";
  }

  async getApiKeyForProvider(provider: string, _sessionId?: string, opts?: { modelId?: string }) {
    record({ kind: "getApiKeyForProvider", provider, modelId: opts?.modelId });
    return "synthetic-test-key";
  }
}
`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(aiDir, "stream.ts"),
    `
import * as fs from "node:fs";

const EVENTS_PATH = process.env.SYNTHETIC_OMPK_EVENTS_PATH!;
const waitingForAbort: Array<() => void> = [];

function record(evt: Record<string, unknown>) {
  fs.appendFileSync(EVENTS_PATH, JSON.stringify({ pid: process.pid, ...evt }) + "\\n", "utf8");
}

export async function completeSimple(
  model: { provider: string; id: string },
  context: { messages: Array<{ content: string }> },
  options: { signal?: AbortSignal }
) {
  const payload = JSON.parse(context.messages[0]?.content || "{}");
  const reqText = String(payload.user_request || "");
  record({ kind: "completeSimple", model: \`\${model.provider}/\${model.id}\`, reqText });

  if (reqText === "__ABORT_ME__") {
    return await new Promise((resolve) => {
      const onAbort = () => {
        record({ kind: "completeSimple_aborted", reqText });
        while (waitingForAbort.length > 0) {
          waitingForAbort.shift()?.();
        }
        resolve({ stopReason: "aborted", errorMessage: "aborted_in_provider", content: [] });
      };
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  if (reqText === "__SUCCEED_ME__") {
    await new Promise<void>((resolve) => {
      const fallback = setTimeout(resolve, 300);
      waitingForAbort.push(() => {
        clearTimeout(fallback);
        setTimeout(resolve, 20);
      });
    });
    return {
      stopReason: "toolUse",
      content: [
        {
          type: "toolCall",
          name: "pk_desktop_action",
          arguments: { kind: "device_status", device: "pk" },
        },
      ],
    };
  }

  return {
    stopReason: "toolUse",
    content: [
      {
        type: "toolCall",
        name: "pk_desktop_action",
        arguments: { kind: "open_page", page: "agent_board" },
      },
    ],
  };
}
`,
    "utf8"
  );

  return {
    tmpDir,
    eventsPath,
    readEvents() {
      if (!fs.existsSync(eventsPath)) return [];
      return fs
        .readFileSync(eventsPath, "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    cleanup: () => removeDirWithRetries(tmpDir),
  };
}

async function waitForEvent(fixture, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = fixture.readEvents().find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for sidecar fixture event");
}

describe("OmpkSidecarClient concurrent RPC cancellation", () => {
  it("aborts one concurrent request while the sibling succeeds on the same child PID without respawn", async () => {
    const fixture = createConcurrentFakeSidecarFixture();
    const client = new OmpkSidecarClient({
      bunPath: fixture.bunPath,
      sidecarEntry: fixture.sidecarEntry,
      ompkRoot: fixture.ompkRoot,
      env: { ...process.env, FAKE_SIDECAR_EVENTS_PATH: fixture.eventsPath },
      logger: { warn() {} },
    });

    try {
      const initialPing = await client.ping();
      assert.equal(initialPing.ok, true);
      const childPid = initialPing.pid;
      assert.equal(typeof childPid, "number");

      const ac1 = new AbortController();
      const req1 = client.planDesktopAction({
        utterance: "__SLOW_ABORT__",
        model: "anthropic/claude-sonnet-4-5",
        signal: ac1.signal,
        timeoutMs: 10000,
      });
      const req2 = client.planDesktopAction({
        utterance: "__CONCURRENT_OK__",
        model: "anthropic/claude-sonnet-4-5",
        timeoutMs: 10000,
      });

      const sent1 = await waitForEvent(
        fixture,
        (e) => e.method === "plan_desktop_action" && e.params?.utterance === "__SLOW_ABORT__"
      );
      await waitForEvent(
        fixture,
        (e) => e.method === "plan_desktop_action" && e.params?.utterance === "__CONCURRENT_OK__"
      );

      ac1.abort("user_cancelled");

      await assert.rejects(req1, /OMPK sidecar request aborted/);
      const cancelEvt = await waitForEvent(
        fixture,
        (e) => e.method === "cancel" && e.params?.id === sent1.id
      );
      assert.equal(cancelEvt.params.reason, "user_cancelled");
      assert.equal(cancelEvt.pid, childPid);

      const res2 = await req2;
      assert.equal(res2.ok, true);
      assert.equal(res2.pid, childPid);
      assert.deepEqual(res2.proposal, { kind: "device_status", device: "pk" });

      const afterPing = await client.ping();
      assert.equal(afterPing.ok, true);
      assert.equal(afterPing.pid, childPid);
    } finally {
      await client.dispose();
      await fixture.cleanup();
    }
  });

  it("handles concurrent cancellation and model eligibility in the real ompkModelSidecar.ts process on the same child PID", async (t) => {
    if (!fs.existsSync(DEFAULT_BUN_PATH)) {
      t.skip("Bun executable not found at default path");
      return;
    }

    const fixture = createSyntheticOmpkRootFixture();
    const client = new OmpkSidecarClient({
      bunPath: DEFAULT_BUN_PATH,
      sidecarEntry: REAL_SIDECAR_ENTRY,
      ompkRoot: fixture.tmpDir,
      env: { ...process.env, SYNTHETIC_OMPK_EVENTS_PATH: fixture.eventsPath },
      logger: { warn() {} },
    });

    try {
      const ping1 = await client.ping();
      assert.equal(ping1.ok, true);
      const childPid = client._proc?.pid;
      assert.equal(typeof childPid, "number");

      const listed = await client.listModels();
      assert.equal(listed.ok, true);
      assert.deepEqual(
        listed.models.map((m) => [m.key, m.unavailableReason]),
        [
          ["anthropic/claude-no-tools", "no_native_tools"],
          ["anthropic/claude-sonnet-4-5", null],
          ["meta-muse-code/muse-1", "unsupported_adapter"],
        ]
      );

      // Explicit incompatible model fails before credential lookup or completeSimple
      const museRes = await client.planDesktopAction({
        utterance: "check desktop status",
        model: "meta-muse-code/muse-1",
      });
      assert.equal(museRes.ok, false);
      assert.equal(museRes.code, "model_incompatible");
      assert.equal(
        fixture.readEvents().filter((e) => e.kind === "getApiKeyForProvider" || e.kind === "completeSimple").length,
        0
      );

      // Two concurrent planning requests on the same real sidecar child: abort one, other succeeds
      const ac1 = new AbortController();
      const req1 = client.planDesktopAction({
        utterance: "__ABORT_ME__",
        model: "anthropic/claude-sonnet-4-5",
        signal: ac1.signal,
        timeoutMs: 10000,
      });
      const req2 = client.planDesktopAction({
        utterance: "__SUCCEED_ME__",
        model: "anthropic/claude-sonnet-4-5",
        timeoutMs: 10000,
      });

      await waitForEvent(fixture, (e) => e.kind === "completeSimple" && e.reqText === "__ABORT_ME__");
      await waitForEvent(fixture, (e) => e.kind === "completeSimple" && e.reqText === "__SUCCEED_ME__");

      ac1.abort("turn_cancelled");
      await assert.rejects(req1, /OMPK sidecar request aborted/);

      const abortedEvt = await waitForEvent(fixture, (e) => e.kind === "completeSimple_aborted");
      assert.equal(abortedEvt.pid, childPid);

      const res2 = await req2;
      assert.equal(res2.ok, true);
      assert.equal(res2.model, "anthropic/claude-sonnet-4-5");
      assert.deepEqual(res2.proposal, { kind: "device_status", device: "pk" });

      // Child PID is unchanged across the entire lifecycle (no respawn)
      const ping2 = await client.ping();
      assert.equal(ping2.ok, true);
      assert.equal(client._proc?.pid, childPid);
    } finally {
      await client.dispose();
      await fixture.cleanup();
    }
  });
});
