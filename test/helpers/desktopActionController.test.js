"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { OmpkSidecarClient } = require("../../src/helpers/ompkSidecarClient");
const {
  DesktopActionController,
  PLANNING_TIMEOUT_MS,
  APPROVAL_TIMEOUT_MS,
  EXECUTION_TIMEOUT_MS,
  TERMINAL_EXECUTION_TIMEOUT_MS,
} = require("../../src/helpers/desktopActionController");
const {
  validateDesktopActionIntent,
  validatePasteText,
} = require("../../src/helpers/desktopActionSchema");
const {
  validateAssistantSender,
  isAllowedRendererOrigin,
} = require("../../src/helpers/desktopActionIpc");

function createFakeClock(start = 1_700_000_000_000) {
  let now = start;
  const timers = new Map();
  let nextId = 1;
  return {
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    advance(ms) {
      now += ms;
      for (const [id, t] of [...timers.entries()]) {
        if (t.at <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    },
  };
}

function createFakeClient(handlers = {}) {
  const calls = [];
  const callsWithOptions = [];
  return {
    calls,
    callsWithOptions,
    async callEnvelope(envelope, options = {}) {
      calls.push(envelope);
      callsWithOptions.push({ envelope, options });
      if (handlers[envelope.phase]) {
        return handlers[envelope.phase](envelope, options);
      }
      if (envelope.phase === "prepare") {
        return {
          v: 1,
          turnId: envelope.turnId,
          actionId: envelope.actionId,
          state: "prepared",
          code: "prepared",
          targetAlias: "pk",
        };
      }
      if (envelope.phase === "execute") {
        return {
          v: 1,
          turnId: envelope.turnId,
          actionId: envelope.actionId,
          state: "verified",
          code: "verified",
          targetAlias: "pk",
          evidenceCode: "ok",
          boardStatus: "logged",
        };
      }
      if (envelope.phase === "cancel" || envelope.phase === "finish") {
        return {
          v: 1,
          turnId: envelope.turnId,
          actionId: envelope.actionId,
          state: envelope.phase === "cancel" ? "cancelled" : envelope.outcome,
          code: "ok",
          targetAlias: "pk",
          boardStatus: "logged",
        };
      }
      return {};
    },
    async dispose() {},
  };
}

describe("desktopActionSchema", () => {
  it("accepts all four catalog intents and rejects extra keys or phase", () => {
    assert.equal(validateDesktopActionIntent({ kind: "open_page", page: "agent_board" }).ok, true);
    assert.equal(validateDesktopActionIntent({ kind: "device_status", device: "pk" }).ok, true);
    assert.equal(validateDesktopActionIntent({ kind: "paste_here", text: "Hello\nWorld\t!" }).ok, true);
    assert.equal(
      validateDesktopActionIntent({ kind: "terminal_recipe", recipe: "openwhispr_git_status" }).ok,
      true
    );

    assert.equal(
      validateDesktopActionIntent({ kind: "open_page", page: "agent_board", extra: 1 }).ok,
      false
    );
    assert.equal(
      validateDesktopActionIntent({ kind: "open_page", page: "https://evil.example" }).ok,
      false
    );
    assert.equal(
      validateDesktopActionIntent({ kind: "device_status", device: "mac2" }).ok,
      false
    );
    assert.equal(
      validateDesktopActionIntent({ kind: "terminal_recipe", recipe: "rm -rf /" }).ok,
      false
    );
    assert.equal(
      validateDesktopActionIntent({ kind: "open_page", page: "agent_board", phase: "execute" }).ok,
      false
    );
  });

  it("enforces strict paste_here text bounds and rejects NUL, ANSI, and bidi overrides", () => {
    assert.equal(validatePasteText("").ok, false);
    assert.equal(validatePasteText("a".repeat(2001)).ok, false);
    assert.equal(validatePasteText("a".repeat(2000)).ok, true);
    assert.equal(validatePasteText("hello\u0000world").ok, false);
    assert.equal(validatePasteText("hello\u001b[31mred").ok, false);
    assert.equal(validatePasteText("hello\u202Eworld").ok, false);
  });
});

describe("DesktopActionController", () => {
  it("executes read-only open_page immediately without modal approval", async () => {
    const clock = createFakeClock();
    const client = createFakeClient();
    let dialogCalled = false;
    const controller = new DesktopActionController({
      platform: "win32",
      client,
      dialog: {
        showMessageBox: async () => {
          dialogCalled = true;
          return { response: 0 };
        },
      },
      ...clock,
    });

    const begin = controller.beginTurn({ webContentsId: 42 });
    assert.equal(begin.ok, true);

    const res = await controller.proposeAction({
      turnId: begin.turnId,
      webContentsId: 42,
      intent: { kind: "open_page", page: "agent_board" },
    });
    assert.equal(res.ok, true);
    assert.equal(res.state.state, "verified");
    assert.equal(dialogCalled, false);
    assert.deepEqual(
      client.calls.map((c) => c.phase),
      ["prepare", "execute"]
    );
  });

  it("requires OS-native approval for terminal_recipe and defaults to Cancel", async () => {
    const clock = createFakeClock();
    const client = createFakeClient();
    let capturedBoxOpts = null;
    const controller = new DesktopActionController({
      platform: "win32",
      client,
      dialog: {
        showMessageBox: async (opts) => {
          capturedBoxOpts = opts;
          return { response: 1 }; // Cancel
        },
      },
      ...clock,
    });

    const begin = controller.beginTurn({ webContentsId: 7 });
    const prop = await controller.proposeAction({
      turnId: begin.turnId,
      webContentsId: 7,
      intent: { kind: "terminal_recipe", recipe: "openwhispr_git_status" },
    });
    assert.equal(prop.ok, true);
    assert.equal(prop.state.state, "waiting-for-user");
    assert.equal(prop.state.preview.command, "git --no-optional-locks status --short --branch");
    assert.equal(prop.state.preview.cwd, "C:/dev/Desktop-Projects/openwhispr");

    // Duplicate proposal yields existing state, never a second prepare
    const dup = await controller.proposeAction({
      turnId: begin.turnId,
      webContentsId: 7,
      intent: { kind: "terminal_recipe", recipe: "openwhispr_git_status" },
    });
    assert.equal(dup.duplicate, true);
    assert.equal(client.calls.length, 1);

    const decision = await controller.requestApproval({
      turnId: begin.turnId,
      actionId: prop.state.actionId,
      webContentsId: 7,
    });
    assert.equal(capturedBoxOpts.defaultId, 1);
    assert.equal(capturedBoxOpts.cancelId, 1);
    assert.equal(decision.state.state, "denied");
    assert.deepEqual(
      client.calls.map((c) => c.phase),
      ["prepare", "finish"]
    );
  });

  it("denies managed unresolved policy and cancels active turn on policy revocation", async () => {
    const clock = createFakeClock();
    const client = createFakeClient();
    const listeners = new Set();
    let policyState = { managed: true, resolved: false, epoch: 1 };
    const policyManager = {
      getState: () => policyState,
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    const controller = new DesktopActionController({
      platform: "win32",
      policyManager,
      client,
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      ...clock,
    });

    // Managed + unresolved is denied at capture
    const deniedBegin = controller.beginTurn({ webContentsId: 1 });
    assert.equal(deniedBegin.ok, false);
    assert.equal(deniedBegin.code, "managed_policy_unresolved");

    // Policy resolves -> capture succeeds
    policyState = { managed: true, resolved: true, agentAllowed: true, epoch: 2 };
    const begin = controller.beginTurn({ webContentsId: 1 });
    assert.equal(begin.ok, true);

    const prop = await controller.proposeAction({
      turnId: begin.turnId,
      webContentsId: 1,
      intent: { kind: "terminal_recipe", recipe: "openwhispr_git_status" },
    });
    assert.equal(prop.state.state, "waiting-for-user");

    // Policy revoked while awaiting approval -> cancels turn
    policyState = { managed: true, resolved: true, agentAllowed: false, epoch: 3 };
    for (const fn of listeners) fn();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(controller.getPublicState().state, "cancelled");
    assert.equal(controller.getPublicState().code, "policy_revoked");
  });

  it("rejects caller mismatch, blur while awaiting approval, and expired turns", async () => {
    const clock = createFakeClock();
    const client = createFakeClient();
    const controller = new DesktopActionController({
      platform: "win32",
      client,
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      ...clock,
    });

    const begin = controller.beginTurn({ webContentsId: 10 });
    const badCaller = await controller.proposeAction({
      turnId: begin.turnId,
      webContentsId: 99,
      intent: { kind: "device_status", device: "pk" },
    });
    assert.equal(badCaller.ok, false);
    assert.equal(badCaller.code, "caller_mismatch");

    const prop = await controller.proposeAction({
      turnId: begin.turnId,
      webContentsId: 10,
      intent: { kind: "terminal_recipe", recipe: "openwhispr_git_status" },
    });
    assert.equal(prop.state.state, "waiting-for-user");

    // Blur to unrelated app invalidates pending approval
    controller.handleWindowBlur();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(controller.getPublicState().state, "cancelled");
    assert.equal(controller.getPublicState().code, "focus_lost");

    // Timeout expires turn
    const begin2 = controller.beginTurn({ webContentsId: 10 });
    clock.advance(PLANNING_TIMEOUT_MS + 1);
    assert.equal(controller.getPublicState().state, "cancelled");
    assert.equal(controller.getPublicState().code, "timeout");
  });

  it("reports uncertain on transport loss after dispatch and never retries", async () => {
    const clock = createFakeClock();
    const client = createFakeClient({
      execute: async () => {
        throw new Error("stdio closed");
      },
    });
    const controller = new DesktopActionController({
      platform: "win32",
      client,
      ...clock,
    });

    const begin = controller.beginTurn({ webContentsId: 5 });
    const res = await controller.proposeAction({
      turnId: begin.turnId,
      webContentsId: 5,
      intent: { kind: "device_status", device: "pk" },
    });
    assert.equal(res.ok, false);
    assert.equal(res.state.state, "uncertain");
    assert.equal(
      client.calls.filter((c) => c.phase === "execute").length,
      1
    );
  });

  it("executes strict Notepad paste in main and blocks when target changes", async () => {
    const clock = createFakeClock();
    const client = createFakeClient({
      execute: async (env) => ({
        v: 1,
        turnId: env.turnId,
        actionId: env.actionId,
        state: "authorized_local_callback",
        code: "paste_authorized",
        targetAlias: "pk",
      }),
    });

    let currentEditorIdentity = "0x1001:doc1";
    const pasted = [];
    const selectionManager = {
      async captureStrictDesktopTarget() {
        return Object.freeze({
          kind: "win32-notepad-strict",
          appName: "Notepad",
          documentTitle: "notes.txt",
          editorIdentity: currentEditorIdentity,
        });
      },
      async pasteStrictDesktopTarget(target, text, { signal } = {}) {
        if (signal?.aborted) {
          return {
            status: "failed",
            evidenceCode: "cancelled_before_dispatch",
            dispatched: false,
          };
        }
        if (!target || target.editorIdentity !== currentEditorIdentity) {
          return {
            status: "failed",
            evidenceCode: "target_changed",
            dispatched: false,
          };
        }
        pasted.push({ target, text, signal });
        return {
          status: "verified",
          evidenceCode: "notepad_paste_verified",
          dispatched: true,
        };
      },
    };

    const captured = await selectionManager.captureStrictDesktopTarget();
    assert.equal(captured.kind, "win32-notepad-strict");

    const controller = new DesktopActionController({
      platform: "win32",
      selectionManager,
      client,
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      ...clock,
    });

    // Simulate switching to another Notepad tab/document before approval
    const begin1 = controller.beginTurn({ webContentsId: 3, capturedTarget: captured });
    const prop1 = await controller.proposeAction({
      turnId: begin1.turnId,
      webContentsId: 3,
      intent: { kind: "paste_here", text: "MARKER-1" },
    });
    currentEditorIdentity = "0x1001:doc2";
    const res1 = await controller.requestApproval({
      turnId: begin1.turnId,
      actionId: prop1.state.actionId,
      webContentsId: 3,
    });
    assert.equal(res1.state.state, "failed");
    assert.equal(res1.state.evidenceCode, "target_changed");
    assert.equal(pasted.length, 0);

    // Now keep target identical -> verified once
    currentEditorIdentity = "0x1001:doc1";
    const begin2 = controller.beginTurn({ webContentsId: 3, capturedTarget: captured });
    const prop2 = await controller.proposeAction({
      turnId: begin2.turnId,
      webContentsId: 3,
      intent: { kind: "paste_here", text: "MARKER-2" },
    });
    const res2 = await controller.requestApproval({
      turnId: begin2.turnId,
      actionId: prop2.state.actionId,
      webContentsId: 3,
    });
    assert.equal(res2.state.state, "verified");
    assert.equal(pasted.length, 1);
    assert.equal(pasted[0].text, "MARKER-2");
    assert.ok(pasted[0].signal instanceof AbortSignal);
    assert.equal(
      client.calls.filter((c) => c.phase === "finish" && c.turnId === begin2.turnId).length,
      1
    );
  });
});

describe("desktopActionIpc sender validation", () => {
  it("allows only local app origin and main frame of the assistant window", () => {
    assert.equal(isAllowedRendererOrigin("file:///C:/app/index.html"), true);
    assert.equal(isAllowedRendererOrigin("http://localhost:5174/?agent=true"), true);
    assert.equal(isAllowedRendererOrigin("https://evil.example/"), false);

    const mainFrame = { url: "file:///C:/app/index.html" };
    const subFrame = { url: "https://evil.example/frame" };
    const webContents = { id: 10, mainFrame };
    const win = {
      isDestroyed: () => false,
      webContents,
    };

    const ok = validateAssistantSender(
      { sender: webContents, senderFrame: mainFrame },
      { window: win }
    );
    assert.equal(ok.ok, true);

    const nested = validateAssistantSender(
      { sender: webContents, senderFrame: subFrame },
      { window: win }
    );
  });
});

function createFakeSidecarFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ompk-sidecar-test-"));
  const eventsPath = path.join(tmpDir, "events.ndjson");
  const entryPath = path.join(tmpDir, "fakeSidecar.js");
  const runnerPath = path.join(tmpDir, "run");

  fs.writeFileSync(
    runnerPath,
    '"use strict";\nrequire(process.argv[2]);\n',
    "utf8"
  );

  const sidecarSource = `
"use strict";
const fs = require("fs");
const readline = require("readline");

const eventsPath = process.env.FAKE_SIDECAR_EVENTS_PATH;
const pingDelayMs = Number(process.env.FAKE_SIDECAR_PING_DELAY_MS || "0");

function record(evt) {
  fs.appendFileSync(eventsPath, JSON.stringify({ pid: process.pid, ...evt }) + "\\n", "utf8");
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
    return;
  }

  const respond = (payload) => {
    process.stdout.write(JSON.stringify({ id: msg.id, ...payload }) + "\\n");
  };

  if (msg.method === "ping") {
    const send = () => respond({ result: { ok: true, pid: process.pid, modelCount: 2 } });
    if (pingDelayMs > 0) {
      setTimeout(send, pingDelayMs);
    } else {
      send();
    }
    return;
  }

  if (msg.method === "list_models") {
    respond({
      result: {
        ok: true,
        pid: process.pid,
        models: [
          {
            key: "anthropic/claude-sonnet-4-5",
            provider: "anthropic",
            id: "claude-sonnet-4-5",
            name: "Claude Sonnet 4.5",
            reasoning: true,
            contextWindow: 200000,
          },
        ],
      },
    });
    return;
  }

  if (msg.method === "hang") {
    return;
  }

  if (msg.method === "crash") {
    process.exit(1);
    return;
  }

  if (msg.method === "plan_desktop_action") {
    if (msg.params && msg.params.utterance === "__HANG__") {
      return;
    }
    if (msg.params && msg.params.utterance === "__CRASH__") {
      process.exit(1);
      return;
    }
    respond({
      result: {
        ok: true,
        pid: process.pid,
        proposal: { kind: "open_page", page: "agent_board" },
      },
    });
    return;
  }

  respond({ error: { code: "unknown_method", message: "Unknown method" } });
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
    async cleanup() {
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          await fs.promises.rm(tmpDir, { recursive: true, force: true });
          return;
        } catch (err) {
          if (attempt === 19 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(err?.code)) {
            throw err;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
      }
    },
  };
}

async function waitForEvent(fixture, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = fixture.readEvents().find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for fake sidecar event");
}

describe("OmpkSidecarClient", () => {
  it("reports missing or non-absolute paths in getConfigStatus and rejects requests", async () => {
    const fixture = createFakeSidecarFixture();
    try {
      const missingAll = new OmpkSidecarClient({
        bunPath: path.join(fixture.tmpDir, "missing-bun.exe"),
        sidecarEntry: path.join(fixture.tmpDir, "missing-sidecar.ts"),
        ompkRoot: path.join(fixture.tmpDir, "missing-ompk"),
        logger: { warn() {} },
      });
      const statusAll = missingAll.getConfigStatus();
      assert.equal(statusAll.ready, false);
      assert.deepEqual(statusAll.missing, ["bun.exe", "ompkModelSidecar.ts", "oh-my-pk"]);
      await assert.rejects(
        () => missingAll.ping(),
        /not configured: missing bun\.exe, ompkModelSidecar\.ts, oh-my-pk/
      );

      const missingEntry = new OmpkSidecarClient({
        bunPath: fixture.bunPath,
        sidecarEntry: "relative/ompkModelSidecar.ts",
        ompkRoot: fixture.ompkRoot,
        logger: { warn() {} },
      });
      const statusEntry = missingEntry.getConfigStatus();
      assert.equal(statusEntry.ready, false);
      assert.deepEqual(statusEntry.missing, ["ompkModelSidecar.ts"]);
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects pending requests on dispose and refuses subsequent requests", async () => {
    const fixture = createFakeSidecarFixture();
    const client = new OmpkSidecarClient({
      bunPath: fixture.bunPath,
      sidecarEntry: fixture.sidecarEntry,
      ompkRoot: fixture.ompkRoot,
      env: { ...process.env, FAKE_SIDECAR_EVENTS_PATH: fixture.eventsPath },
      logger: { warn() {} },
    });
    try {
      const pending = client.request("hang", {}, { timeoutMs: 10000 });
      await waitForEvent(fixture, (e) => e.method === "hang");

      await client.dispose();
      await assert.rejects(pending, /OmpkSidecarClient disposed/);
      await assert.rejects(() => client.ping(), /OmpkSidecarClient has been disposed/);
    } finally {
      await client.dispose();
      await fixture.cleanup();
    }
  });

  it("cancels pre-aborted and in-flight requests via AbortSignal while keeping sidecar warm", async () => {
    const fixture = createFakeSidecarFixture();
    const client = new OmpkSidecarClient({
      bunPath: fixture.bunPath,
      sidecarEntry: fixture.sidecarEntry,
      ompkRoot: fixture.ompkRoot,
      env: { ...process.env, FAKE_SIDECAR_EVENTS_PATH: fixture.eventsPath },
      logger: { warn() {} },
    });
    try {
      const preAborted = new AbortController();
      preAborted.abort("already_cancelled");
      await assert.rejects(
        () => client.planDesktopAction({ utterance: "hello", signal: preAborted.signal }),
        /OMPK sidecar request aborted/
      );
      assert.equal(fixture.readEvents().length, 0);

      const initialPing = await client.ping();
      const ac = new AbortController();
      const inFlight = client.planDesktopAction({
        utterance: "__HANG__",
        model: "anthropic/claude-sonnet-4-5",
        signal: ac.signal,
        timeoutMs: 10000,
      });
      const sent = await waitForEvent(fixture, (e) => e.method === "plan_desktop_action");
      ac.abort("user_cancelled");
      await assert.rejects(inFlight, /OMPK sidecar request aborted/);

      const cancelEvt = await waitForEvent(
        fixture,
        (e) => e.method === "cancel" && e.params?.id === sent.id
      );
      assert.equal(cancelEvt.params.reason, "user_cancelled");

      const afterPing = await client.ping();
      assert.equal(afterPing.ok, true);
      assert.equal(afterPing.pid, initialPing.pid);
    } finally {
      await client.dispose();
      await fixture.cleanup();
    }
  });

  it("rejects in-flight request on unexpected exit without replay and lazily respawns on next request", async () => {
    const fixture = createFakeSidecarFixture();
    const client = new OmpkSidecarClient({
      bunPath: fixture.bunPath,
      sidecarEntry: fixture.sidecarEntry,
      ompkRoot: fixture.ompkRoot,
      env: { ...process.env, FAKE_SIDECAR_EVENTS_PATH: fixture.eventsPath },
      logger: { warn() {} },
    });
    try {
      const firstPing = await client.ping();
      const crashPromise = client.planDesktopAction({
        utterance: "__CRASH__",
        model: "anthropic/claude-sonnet-4-5",
      });
      await assert.rejects(crashPromise, /OMPK sidecar (exited|stdout closed)/);

      await new Promise((r) => setTimeout(r, 50));
      const planEvents = fixture
        .readEvents()
        .filter((e) => e.method === "plan_desktop_action");
      assert.equal(planEvents.length, 1);

      const respawnedList = await client.listModels();
      assert.equal(respawnedList.ok, true);
      assert.notEqual(respawnedList.pid, firstPing.pid);
      assert.equal(respawnedList.models.length, 1);
    } finally {
      await client.dispose();
      await fixture.cleanup();
    }
  });

  it("deduplicates concurrent warmup() calls (single-flight) and re-warms after exit", async () => {
    const fixture = createFakeSidecarFixture();
    const client = new OmpkSidecarClient({
      bunPath: fixture.bunPath,
      sidecarEntry: fixture.sidecarEntry,
      ompkRoot: fixture.ompkRoot,
      env: {
        ...process.env,
        FAKE_SIDECAR_EVENTS_PATH: fixture.eventsPath,
        FAKE_SIDECAR_PING_DELAY_MS: "50",
      },
      logger: { warn() {} },
    });
    try {
      const p1 = client.warmup();
      const p2 = client.warmup();
      const p3 = client.warmup();
      assert.equal(p1, p2);
      assert.equal(p2, p3);

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      assert.equal(r1.ok, true);
      assert.equal(r1.pid, r2.pid);
      assert.equal(r2.pid, r3.pid);

      const p4 = client.warmup();
      assert.equal(p4, p1);
      await p4;
      assert.equal(fixture.readEvents().filter((e) => e.method === "ping").length, 1);

      await assert.rejects(() => client.request("crash"), /OMPK sidecar (exited|stdout closed)/);

      const r5 = await client.warmup();
      assert.equal(r5.ok, true);
      assert.notEqual(r5.pid, r1.pid);
      assert.equal(fixture.readEvents().filter((e) => e.method === "ping").length, 2);
    } finally {
      await client.dispose();
      await fixture.cleanup();
    }
  });
});

describe("DesktopActionController.runOmpkRestrictedPlan", () => {
  it("requires beginPlanning, forwards utterance/model/signal, and propagates cancellation to signal", async () => {
    const clock = createFakeClock();
    const capturedCalls = [];
    const controller = new DesktopActionController({
      platform: "win32",
      client: createFakeClient(),
      ompkPlannerRunner: async (params) => {
        capturedCalls.push(params);
        return {
          ok: true,
          proposal: { kind: "open_page", page: "agent_board" },
        };
      },
      ...clock,
    });

    const begin = controller.beginTurn({ webContentsId: 12 });
    assert.equal(begin.ok, true);

    // Must transition to planning via beginPlanning before running planner
    const beforePlanning = await controller.runOmpkRestrictedPlan({
      turnId: begin.turnId,
      webContentsId: 12,
      utterance: "open agent board",
      model: "anthropic/claude-sonnet-4-5",
    });
    assert.equal(beforePlanning.ok, false);
    assert.equal(beforePlanning.code, "invalid_state");
    assert.equal(capturedCalls.length, 0);

    const planning = controller.beginPlanning({ turnId: begin.turnId, webContentsId: 12 });
    assert.equal(planning.ok, true);

    const res = await controller.runOmpkRestrictedPlan({
      turnId: begin.turnId,
      webContentsId: 12,
      utterance: "open agent board",
      model: "anthropic/claude-sonnet-4-5",
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.proposal, { kind: "open_page", page: "agent_board" });
    assert.equal(capturedCalls.length, 1);
    assert.equal(capturedCalls[0].utterance, "open agent board");
    assert.equal(capturedCalls[0].model, "anthropic/claude-sonnet-4-5");
    assert.ok(capturedCalls[0].signal instanceof AbortSignal);
    assert.equal(capturedCalls[0].signal.aborted, false);

    // In-flight cancellation aborts the forwarded signal
    let releaseRunner;
    let inflightSignal = null;
    const controller2 = new DesktopActionController({
      platform: "win32",
      client: createFakeClient(),
      ompkPlannerRunner: async ({ signal }) => {
        inflightSignal = signal;
        return new Promise((resolve) => {
          releaseRunner = () => resolve({ ok: true, proposal: { kind: "device_status", device: "pk" } });
        });
      },
      ...clock,
    });
    const begin2 = controller2.beginTurn({ webContentsId: 15 });
    assert.equal(controller2.beginPlanning({ turnId: begin2.turnId, webContentsId: 15 }).ok, true);
    const inflight = controller2.runOmpkRestrictedPlan({
      turnId: begin2.turnId,
      webContentsId: 15,
      utterance: "check device status",
      model: "openai/gpt-5",
    });
    assert.ok(inflightSignal instanceof AbortSignal);
    assert.equal(inflightSignal.aborted, false);

    await controller2.cancelTurn({ turnId: begin2.turnId, webContentsId: 15, reason: "user_cancelled" });
    assert.equal(inflightSignal.aborted, true);
    assert.equal(inflightSignal.reason, "user_cancelled");
    releaseRunner();
    const cancelledRes = await inflight;
    assert.equal(cancelledRes.ok, false);
    assert.equal(cancelledRes.code, "user_cancelled");
  });

  it("denies caller mismatch without invoking ompkPlannerRunner", async () => {
    const clock = createFakeClock();
    let runnerCalls = 0;
    const controller = new DesktopActionController({
      platform: "win32",
      client: createFakeClient(),
      ompkPlannerRunner: async () => {
        runnerCalls += 1;
        return { ok: true, proposal: { kind: "device_status", device: "pk" } };
      },
      ...clock,
    });

    const begin = controller.beginTurn({ webContentsId: 21 });
    assert.equal(controller.beginPlanning({ turnId: begin.turnId, webContentsId: 21 }).ok, true);

    const mismatch = await controller.runOmpkRestrictedPlan({
      turnId: begin.turnId,
      webContentsId: 99,
      utterance: "check pk",
      model: "anthropic/claude-sonnet-4-5",
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, "caller_mismatch");
    assert.equal(runnerCalls, 0);
    assert.equal(controller.getPublicState().state, "planning");
  });

  it("denies revoked policy before, during, and after ompkPlannerRunner execution", async () => {
    const clock = createFakeClock();
    const listeners = new Set();
    let policyState = {
      managed: true,
      resolved: true,
      agentAllowed: true,
      localOnly: true,
      epoch: 1,
    };
    const policyManager = {
      getState: () => policyState,
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };

    // 1. Pre-run remote model block (localOnly: true)
    let runnerCalls = 0;
    const controller1 = new DesktopActionController({
      platform: "win32",
      policyManager,
      client: createFakeClient(),
      ompkPlannerRunner: async () => {
        runnerCalls += 1;
        return { ok: true, proposal: { kind: "open_page", page: "agent_board" } };
      },
      ...clock,
    });
    const b1 = controller1.beginTurn({ webContentsId: 30 });
    assert.equal(b1.ok, true);
    assert.equal(controller1.beginPlanning({ turnId: b1.turnId, webContentsId: 30 }).ok, true);
    const deniedPre = await controller1.runOmpkRestrictedPlan({
      turnId: b1.turnId,
      webContentsId: 30,
      utterance: "open agent board",
      model: "anthropic/claude-sonnet-4-5",
    });
    assert.equal(deniedPre.ok, false);
    assert.equal(deniedPre.code, "policy_remote_model_blocked");
    assert.equal(runnerCalls, 0);
    assert.equal(controller1.getPublicState().state, "cancelled");
    assert.equal(controller1.getPublicState().code, "policy_revoked");
    await controller1.dispose();

    // 2. Mid-flight policy revocation via subscribe aborts runner signal
    policyState = {
      managed: true,
      resolved: true,
      agentAllowed: true,
      remoteModelsAllowed: true,
      epoch: 2,
    };
    let releaseMid;
    let midSignal = null;
    const controller2 = new DesktopActionController({
      platform: "win32",
      policyManager,
      client: createFakeClient(),
      ompkPlannerRunner: async ({ signal }) => {
        midSignal = signal;
        return new Promise((resolve) => {
          releaseMid = () => resolve({ ok: true, proposal: { kind: "open_page", page: "agent_board" } });
        });
      },
      ...clock,
    });
    const b2 = controller2.beginTurn({ webContentsId: 31 });
    assert.equal(controller2.beginPlanning({ turnId: b2.turnId, webContentsId: 31 }).ok, true);
    const midPromise = controller2.runOmpkRestrictedPlan({
      turnId: b2.turnId,
      webContentsId: 31,
      utterance: "open agent board",
      model: "anthropic/claude-sonnet-4-5",
    });
    assert.ok(midSignal instanceof AbortSignal);
    assert.equal(midSignal.aborted, false);

    policyState = {
      managed: true,
      resolved: true,
      agentAllowed: true,
      remoteModelsAllowed: false,
      epoch: 3,
    };
    for (const fn of listeners) fn();
    assert.equal(midSignal.aborted, true);
    assert.equal(midSignal.reason, "policy_revoked");

    releaseMid();
    const deniedMid = await midPromise;
    assert.equal(deniedMid.ok, false);
    assert.equal(deniedMid.code, "policy_revoked");
    assert.equal(controller2.getPublicState().state, "cancelled");
    await controller2.dispose();

    // 3. Post-run policy revocation without subscriber notification
    policyState = {
      managed: true,
      resolved: true,
      agentAllowed: true,
      remoteModelsAllowed: true,
      epoch: 4,
    };
    const controller3 = new DesktopActionController({
      platform: "win32",
      policyManager,
      client: createFakeClient(),
      ompkPlannerRunner: async () => {
        policyState = {
          managed: true,
          resolved: true,
          agentAllowed: false,
          epoch: 5,
        };
        return { ok: true, proposal: { kind: "open_page", page: "agent_board" } };
      },
      ...clock,
    });
    const b3 = controller3.beginTurn({ webContentsId: 32 });
    assert.equal(controller3.beginPlanning({ turnId: b3.turnId, webContentsId: 32 }).ok, true);
    const deniedPost = await controller3.runOmpkRestrictedPlan({
      turnId: b3.turnId,
      webContentsId: 32,
      utterance: "open agent board",
      model: "anthropic/claude-sonnet-4-5",
    });
    assert.equal(deniedPost.ok, false);
    assert.equal(deniedPost.code, "policy_blocked");
    assert.equal(controller3.getPublicState().state, "cancelled");
    assert.equal(controller3.getPublicState().code, "policy_revoked");
    await controller3.dispose();
  });
});

describe("DesktopActionController contracts C1-C3 and late-await guards", () => {
  it("keeps timeout constants at 30s/60s/15s and raises TERMINAL_EXECUTION_TIMEOUT_MS to 50_000", async () => {
    assert.equal(PLANNING_TIMEOUT_MS, 30_000);
    assert.equal(APPROVAL_TIMEOUT_MS, 60_000);
    assert.equal(EXECUTION_TIMEOUT_MS, 15_000);
    assert.equal(TERMINAL_EXECUTION_TIMEOUT_MS, 50_000);

    const clock = createFakeClock();
    let releaseTerminalExec;
    const client = createFakeClient({
      execute: (env) =>
        new Promise((resolve) => {
          releaseTerminalExec = () =>
            resolve({
              v: 1,
              turnId: env.turnId,
              actionId: env.actionId,
              state: "verified",
              code: "exit_0",
              targetAlias: "pk",
              evidenceCode: "exit_0",
              boardStatus: "logged",
            });
        }),
    });
    const controller = new DesktopActionController({
      platform: "win32",
      client,
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      ...clock,
    });

    const begin = controller.beginTurn({ webContentsId: 1 });
    const prop = await controller.proposeAction({
      turnId: begin.turnId,
      webContentsId: 1,
      intent: { kind: "terminal_recipe", recipe: "openwhispr_git_status" },
    });
    const execPromise = controller.requestApproval({
      turnId: begin.turnId,
      actionId: prop.state.actionId,
      webContentsId: 1,
    });
    await new Promise((r) => setImmediate(r));

    const execCall = client.callsWithOptions.find((c) => c.envelope.phase === "execute");
    assert.ok(execCall);
    assert.equal(execCall.options.timeoutMs, 50_000);

    // Still executing at 49_999 ms; times out cleanly past 50_000 ms
    clock.advance(49_999);
    assert.equal(controller.getPublicState().state, "executing");
    clock.advance(2);
    assert.equal(controller.getPublicState().state, "uncertain");
    assert.equal(controller.getPublicState().code, "execution_timeout");

    releaseTerminalExec();
    await execPromise;
    assert.equal(controller.getPublicState().state, "uncertain");
  });

  it("getPlannerPolicyStatus returns the exact verdict runOmpkRestrictedPlan uses without touching turns", async () => {
    const clock = createFakeClock();
    let policyState = {
      managed: true,
      resolved: true,
      agentAllowed: true,
      remoteModelsAllowed: false,
      epoch: 7,
    };
    const policyManager = {
      getState: () => policyState,
      subscribe: () => () => {},
    };
    const controller = new DesktopActionController({
      platform: "win32",
      policyManager,
      client: createFakeClient(),
      ompkPlannerRunner: async () => ({
        ok: true,
        proposal: { kind: "device_status", device: "pk" },
      }),
      ...clock,
    });

    // Read-only when idle: creates no turn
    assert.equal(controller.getPublicState().state, "idle");
    const localStatus = controller.getPlannerPolicyStatus({ remoteModel: false });
    assert.deepEqual(localStatus, { allowed: true, reason: null, epoch: 7 });
    const remoteBlocked = controller.getPlannerPolicyStatus({
      remoteModel: true,
      model: "anthropic/claude-sonnet-4-5",
    });
    assert.deepEqual(remoteBlocked, {
      allowed: false,
      reason: "policy_remote_model_blocked",
      epoch: 7,
    });
    assert.equal(controller.getPublicState().state, "idle");
    assert.equal(controller.getPublicState().turnId, null);

    // Read-only while a turn is active: does not mutate or cancel the active turn
    const begin = controller.beginTurn({ webContentsId: 4 });
    assert.equal(begin.ok, true);
    assert.equal(controller.beginPlanning({ turnId: begin.turnId, webContentsId: 4 }).ok, true);
    const queryDuringPlanning = controller.getPlannerPolicyStatus({ remoteModel: true });
    assert.equal(queryDuringPlanning.allowed, false);
    assert.equal(queryDuringPlanning.reason, "policy_remote_model_blocked");
    assert.equal(controller.getPublicState().state, "planning");
    assert.equal(controller.getPublicState().turnId, begin.turnId);

    // Matches runOmpkRestrictedPlan verdict on the same policy state
    const planDenied = await controller.runOmpkRestrictedPlan({
      turnId: begin.turnId,
      webContentsId: 4,
      utterance: "check desktop status",
      model: "anthropic/claude-sonnet-4-5",
    });
    assert.equal(planDenied.ok, false);
    assert.equal(planDenied.code, remoteBlocked.reason);

    // Remote allowed -> both agree
    policyState = {
      managed: true,
      resolved: true,
      agentAllowed: true,
      remoteModelsAllowed: true,
      epoch: 8,
    };
    assert.deepEqual(controller.getPlannerPolicyStatus({ remoteModel: true }), {
      allowed: true,
      reason: null,
      epoch: 8,
    });
    const begin2 = controller.beginTurn({ webContentsId: 4 });
    assert.equal(controller.beginPlanning({ turnId: begin2.turnId, webContentsId: 4 }).ok, true);
    const planAllowed = await controller.runOmpkRestrictedPlan({
      turnId: begin2.turnId,
      webContentsId: 4,
      utterance: "check desktop status",
      model: "anthropic/claude-sonnet-4-5",
    });
    assert.equal(planAllowed.ok, true);
  });

  it("cancels planning turn on policy epoch change and refuses subsequent proposeAction", async () => {
    const clock = createFakeClock();
    const listeners = new Set();
    let policyState = {
      managed: true,
      resolved: true,
      agentAllowed: true,
      epoch: 1,
    };
    const client = createFakeClient();
    const controller = new DesktopActionController({
      platform: "win32",
      policyManager: {
        getState: () => policyState,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
      client,
      ...clock,
    });

    const begin = controller.beginTurn({ webContentsId: 9 });
    assert.equal(controller.beginPlanning({ turnId: begin.turnId, webContentsId: 9 }).ok, true);
    assert.equal(controller.getPublicState().state, "planning");

    // Policy subscriber fires with a new epoch while planning
    policyState = {
      managed: true,
      resolved: true,
      agentAllowed: true,
      epoch: 2,
    };
    for (const fn of listeners) fn();

    assert.equal(controller.getPublicState().state, "cancelled");
    assert.equal(controller.getPublicState().code, "policy_revoked");

    const lateProposal = await controller.proposeAction({
      turnId: begin.turnId,
      webContentsId: 9,
      intent: { kind: "device_status", device: "pk" },
    });
    assert.equal(lateProposal.ok, false);
    assert.equal(lateProposal.code, "invalid_state");
    assert.equal(client.calls.length, 0);
  });

  it("attachCapturedTarget attaches once on nonterminal pre-prepare turns and refuses mismatched, duplicate, prepared, or terminal turns", async () => {
    const clock = createFakeClock();
    const client = createFakeClient();
    const controller = new DesktopActionController({
      platform: "win32",
      client,
      dialog: { showMessageBox: async () => ({ response: 1 }) },
      ...clock,
    });

    const targetA = Object.freeze({
      kind: "win32-notepad-strict",
      appName: "Notepad",
      documentTitle: "a.txt",
    });
    const targetB = Object.freeze({
      kind: "win32-notepad-strict",
      appName: "Notepad",
      documentTitle: "b.txt",
    });

    // Idle / invalid arguments refused
    assert.equal(controller.attachCapturedTarget("missing-turn", targetA), false);

    const begin1 = controller.beginTurn({ webContentsId: 2 });
    assert.equal(controller.getPublicState().hasCapturedTarget, false);
    assert.equal(controller.attachCapturedTarget("wrong-turn-id", targetA), false);
    assert.equal(controller.attachCapturedTarget(begin1.turnId, null), false);

    // Attaches once on matching captured turn; second attach refused
    assert.equal(controller.attachCapturedTarget(begin1.turnId, targetA), true);
    assert.equal(controller.getPublicState().hasCapturedTarget, true);
    assert.equal(controller.attachCapturedTarget(begin1.turnId, targetB), false);
    assert.equal(controller._activeTurn.capturedTarget, targetA);

    // Terminal turn refused
    const begin2 = controller.beginTurn({ webContentsId: 2 });
    await controller.cancelTurn({ turnId: begin2.turnId, webContentsId: 2 });
    assert.equal(controller.getPublicState().state, "cancelled");
    assert.equal(controller.attachCapturedTarget(begin2.turnId, targetA), false);

    // Prepared / waiting-for-user turn refused
    const begin3 = controller.beginTurn({ webContentsId: 2 });
    const prop3 = await controller.proposeAction({
      turnId: begin3.turnId,
      webContentsId: 2,
      intent: { kind: "terminal_recipe", recipe: "openwhispr_git_status" },
    });
    assert.equal(prop3.state.state, "waiting-for-user");
    assert.equal(controller.attachCapturedTarget(begin3.turnId, targetA), false);
  });

  it("delayed authorized_local_callback after Escape (cancelTurn) and after timeout performs zero paste calls, sends no second finish, and leaves newer turn timer/state untouched", async () => {
    for (const invalidationMode of ["escape", "timeout"]) {
      const clock = createFakeClock();
      const pendingExecutes = new Map();
      const client = createFakeClient({
        execute: (env) =>
          new Promise((resolve) => {
            pendingExecutes.set(env.turnId, () =>
              resolve({
                v: 1,
                turnId: env.turnId,
                actionId: env.actionId,
                state: "authorized_local_callback",
                code: "paste_authorized",
                targetAlias: "pk",
              })
            );
          }),
      });

      const pasteCalls = [];
      const target = Object.freeze({
        kind: "win32-notepad-strict",
        appName: "Notepad",
        documentTitle: "notes.txt",
      });
      const selectionManager = {
        async pasteStrictDesktopTarget(t, text, opts) {
          pasteCalls.push({ target: t, text, opts });
          return {
            status: "verified",
            evidenceCode: "notepad_paste_verified",
            dispatched: true,
          };
        },
      };

      const emitted = [];
      const controller = new DesktopActionController({
        platform: "win32",
        selectionManager,
        client,
        dialog: { showMessageBox: async () => ({ response: 0 }) },
        onStateChange: (s) => emitted.push(s),
        ...clock,
      });

      // Turn 1 enters executing with pending execute(authorized_local_callback)
      const begin1 = controller.beginTurn({ webContentsId: 11, capturedTarget: target });
      const prop1 = await controller.proposeAction({
        turnId: begin1.turnId,
        webContentsId: 11,
        intent: { kind: "paste_here", text: "STALE-TEXT" },
      });
      const approval1Promise = controller.requestApproval({
        turnId: begin1.turnId,
        actionId: prop1.state.actionId,
        webContentsId: 11,
      });
      await new Promise((r) => setImmediate(r));
      assert.equal(controller.getPublicState().state, "executing");
      assert.equal(typeof pendingExecutes.get(begin1.turnId), "function");

      if (invalidationMode === "escape") {
        await controller.cancelTurn({
          turnId: begin1.turnId,
          webContentsId: 11,
          reason: "user_cancelled",
        });
        assert.equal(controller.getPublicState().state, "cancelled");
        assert.equal(controller.getPublicState().code, "user_cancelled");
      } else {
        clock.advance(EXECUTION_TIMEOUT_MS + 1);
        await new Promise((r) => setImmediate(r));
        assert.equal(controller.getPublicState().state, "cancelled");
        assert.equal(controller.getPublicState().code, "timeout");
      }

      // Turn 2 completes a normal paste (1 paste call, 1 finish envelope), then Turn 3 starts with an active planning timer
      const begin2 = controller.beginTurn({ webContentsId: 11, capturedTarget: target });
      const prop2 = await controller.proposeAction({
        turnId: begin2.turnId,
        webContentsId: 11,
        intent: { kind: "paste_here", text: "FRESH-TEXT" },
      });
      const approval2Promise = controller.requestApproval({
        turnId: begin2.turnId,
        actionId: prop2.state.actionId,
        webContentsId: 11,
      });
      await new Promise((r) => setImmediate(r));
      pendingExecutes.get(begin2.turnId)();
      const res2 = await approval2Promise;
      assert.equal(res2.ok, true);
      assert.equal(res2.state.state, "verified");
      assert.equal(pasteCalls.length, 1);
      assert.equal(pasteCalls[0].text, "FRESH-TEXT");
      assert.equal(
        client.calls.filter((c) => c.phase === "finish").length,
        1,
        "normal completion sends exactly one finish envelope"
      );

      const begin3 = controller.beginTurn({ webContentsId: 11, capturedTarget: target });
      assert.equal(controller.getPublicState().turnId, begin3.turnId);
      assert.equal(controller.getPublicState().state, "captured");
      emitted.length = 0;

      // Now resolve Turn 1's delayed authorized_local_callback
      pendingExecutes.get(begin1.turnId)();
      const staleRes1 = await approval1Promise;
      assert.equal(staleRes1.ok, false);

      // Zero paste calls for Turn 1, no second finish envelope, Turn 3 state & timer untouched
      assert.equal(pasteCalls.length, 1, `${invalidationMode}: zero paste calls for invalidated turn`);
      assert.equal(
        client.calls.filter((c) => c.phase === "finish").length,
        1,
        `${invalidationMode}: no second finish envelope`
      );
      assert.equal(
        client.calls.filter((c) => c.phase === "finish" && c.turnId === begin1.turnId).length,
        0
      );
      assert.equal(controller.getPublicState().turnId, begin3.turnId);
      assert.equal(controller.getPublicState().state, "captured");
      assert.deepEqual(emitted, [], `${invalidationMode}: no state emitted over newer turn`);

      // Turn 3's timer was NOT cleared by Turn 1's late completion
      clock.advance(PLANNING_TIMEOUT_MS + 1);
      await new Promise((r) => setImmediate(r));
      assert.equal(controller.getPublicState().turnId, begin3.turnId);
      assert.equal(controller.getPublicState().state, "cancelled");
      assert.equal(controller.getPublicState().code, "timeout");
    }
  });

  it("late transport rejection after explicit beginTurn supersession does not overwrite newer turn or clear its timer", async () => {
    const clock = createFakeClock();
    const rejectors = new Map();
    const client = createFakeClient({
      execute: (env) =>
        new Promise((_resolve, reject) => {
          rejectors.set(env.turnId, (err) => reject(err));
        }),
    });

    const emitted = [];
    const controller = new DesktopActionController({
      platform: "win32",
      client,
      onStateChange: (s) => emitted.push(s),
      ...clock,
    });

    const begin1 = controller.beginTurn({ webContentsId: 20 });
    const prop1Promise = controller.proposeAction({
      turnId: begin1.turnId,
      webContentsId: 20,
      intent: { kind: "device_status", device: "pk" },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(controller.getPublicState().state, "executing");

    // Explicit beginTurn supersedes Turn 1
    const begin2 = controller.beginTurn({ webContentsId: 20 });
    assert.equal(controller.getPublicState().turnId, begin2.turnId);
    assert.equal(controller.getPublicState().state, "captured");
    emitted.length = 0;

    // Late transport error on Turn 1 must not overwrite Turn 2 or clear Turn 2's timer
    rejectors.get(begin1.turnId)(new Error("stdio pipe broken"));
    const res1 = await prop1Promise;
    assert.equal(res1.ok, false);
    assert.equal(controller.getPublicState().turnId, begin2.turnId);
    assert.equal(controller.getPublicState().state, "captured");
    assert.deepEqual(emitted, []);

    clock.advance(PLANNING_TIMEOUT_MS + 1);
    await new Promise((r) => setImmediate(r));
    assert.equal(controller.getPublicState().turnId, begin2.turnId);
    assert.equal(controller.getPublicState().state, "cancelled");
    assert.equal(controller.getPublicState().code, "timeout");
  });

  it("maps dispatched:false paste failures to failed, keeps post-dispatch missing verification uncertain, and guards supersession during paste", async () => {
    const clock = createFakeClock();
    const client = createFakeClient({
      execute: async (env) => ({
        v: 1,
        turnId: env.turnId,
        actionId: env.actionId,
        state: "authorized_local_callback",
        code: "paste_authorized",
        targetAlias: "pk",
      }),
    });

    const target = Object.freeze({
      kind: "win32-notepad-strict",
      appName: "Notepad",
      documentTitle: "notes.txt",
    });
    let nextPasteImpl = null;
    const selectionManager = {
      pasteStrictDesktopTarget: (...args) => nextPasteImpl(...args),
    };
    const emitted = [];
    const controller = new DesktopActionController({
      platform: "win32",
      selectionManager,
      client,
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      onStateChange: (s) => emitted.push(s),
      ...clock,
    });

    // 1. dispatched: false -> failed (cancelled_before_dispatch)
    nextPasteImpl = async (_target, _text, { signal }) => {
      assert.ok(signal instanceof AbortSignal);
      return {
        status: "failed",
        evidenceCode: "cancelled_before_dispatch",
        dispatched: false,
      };
    };
    const b1 = controller.beginTurn({ webContentsId: 6, capturedTarget: target });
    const p1 = await controller.proposeAction({
      turnId: b1.turnId,
      webContentsId: 6,
      intent: { kind: "paste_here", text: "A" },
    });
    const r1 = await controller.requestApproval({
      turnId: b1.turnId,
      actionId: p1.state.actionId,
      webContentsId: 6,
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.state.state, "failed");
    assert.equal(r1.state.evidenceCode, "cancelled_before_dispatch");

    // 2. dispatched: true without verification -> stays uncertain (never upgraded)
    nextPasteImpl = async () => ({
      status: "uncertain",
      evidenceCode: "notepad_paste_postcondition_unverified",
      dispatched: true,
    });
    const b2 = controller.beginTurn({ webContentsId: 6, capturedTarget: target });
    const p2 = await controller.proposeAction({
      turnId: b2.turnId,
      webContentsId: 6,
      intent: { kind: "paste_here", text: "B" },
    });
    const r2 = await controller.requestApproval({
      turnId: b2.turnId,
      actionId: p2.state.actionId,
      webContentsId: 6,
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.state.state, "uncertain");
    assert.equal(r2.state.evidenceCode, "notepad_paste_postcondition_unverified");

    // 3. Turn superseded while pasteStrictDesktopTarget is awaiting does not clear newer turn's timer or emit over it
    let releasePaste;
    nextPasteImpl = () =>
      new Promise((resolve) => {
        releasePaste = () =>
          resolve({
            status: "verified",
            evidenceCode: "notepad_paste_verified",
            dispatched: true,
          });
      });
    const b3 = controller.beginTurn({ webContentsId: 6, capturedTarget: target });
    const p3 = await controller.proposeAction({
      turnId: b3.turnId,
      webContentsId: 6,
      intent: { kind: "paste_here", text: "C" },
    });
    const r3Promise = controller.requestApproval({
      turnId: b3.turnId,
      actionId: p3.state.actionId,
      webContentsId: 6,
    });
    await new Promise((r) => setImmediate(r));

    const b4 = controller.beginTurn({ webContentsId: 6, capturedTarget: target });
    assert.equal(controller.getPublicState().turnId, b4.turnId);
    assert.equal(controller.getPublicState().state, "captured");
    emitted.length = 0;

    releasePaste();
    const r3 = await r3Promise;
    assert.equal(r3.ok, false);
    assert.equal(r3.code, "superseded");
    assert.equal(controller.getPublicState().turnId, b4.turnId);
    assert.equal(controller.getPublicState().state, "captured");
    assert.deepEqual(emitted, []);

    clock.advance(PLANNING_TIMEOUT_MS + 1);
    await new Promise((r) => setImmediate(r));
    assert.equal(controller.getPublicState().turnId, b4.turnId);
    assert.equal(controller.getPublicState().state, "cancelled");
    assert.equal(controller.getPublicState().code, "timeout");
  });

  it("commits paste terminal state and clears timer before finish RPC so mid-finish cancel/close/timeout cannot emit uncertain or double-emit", async () => {
    const clock = createFakeClock();
    let resolveFinish;
    const client = createFakeClient({
      execute: async (env) => ({
        v: 1,
        turnId: env.turnId,
        actionId: env.actionId,
        state: "authorized_local_callback",
        code: "paste_authorized",
        targetAlias: "pk",
      }),
      finish: () =>
        new Promise((resolve) => {
          resolveFinish = (resp) => resolve(resp);
        }),
    });

    const target = Object.freeze({
      kind: "win32-notepad-strict",
      appName: "Notepad",
      documentTitle: "notes.txt",
    });
    const selectionManager = {
      pasteStrictDesktopTarget: async () => ({
        status: "verified",
        evidenceCode: "notepad_paste_verified",
        dispatched: true,
      }),
    };

    const emitted = [];
    const controller = new DesktopActionController({
      platform: "win32",
      selectionManager,
      client,
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      onStateChange: (s) => emitted.push(s),
      ...clock,
    });

    const begin = controller.beginTurn({ webContentsId: 31, capturedTarget: target });
    const prop = await controller.proposeAction({
      turnId: begin.turnId,
      webContentsId: 31,
      intent: { kind: "paste_here", text: "VERIFIED-ONCE" },
    });
    const approvalPromise = controller.requestApproval({
      turnId: begin.turnId,
      actionId: prop.state.actionId,
      webContentsId: 31,
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(typeof resolveFinish, "function", "finish RPC is now in flight");
    emitted.length = 0;

    // Drive Escape, window close, and 15s timer while finish RPC is still awaiting
    await controller.cancelTurn({
      turnId: begin.turnId,
      webContentsId: 31,
      reason: "user_cancelled",
    });
    controller.handleWindowHiddenOrClosed();
    clock.advance(EXECUTION_TIMEOUT_MS + 100);
    await new Promise((r) => setImmediate(r));

    assert.equal(controller.getPublicState().state, "verified");
    assert.deepEqual(emitted, [], "no uncertain overwrite or premature emit while finish is pending");

    resolveFinish({
      v: 1,
      turnId: begin.turnId,
      actionId: prop.state.actionId,
      state: "verified",
      code: "notepad_paste_verified",
      targetAlias: "pk",
      boardStatus: "logged",
    });
    const res = await approvalPromise;
    assert.equal(res.ok, true);
    assert.equal(res.state.state, "verified");
    assert.equal(res.state.evidenceCode, "notepad_paste_verified");
    assert.equal(res.state.boardStatus, "logged");
    assert.equal(emitted.length, 1, "emits terminal verified state exactly once");
    assert.equal(emitted[0].state, "verified");
  });

  it("defers dispatched until paste settles: live cancelTurn mid-paste emits one matching HUD/Board outcome and timeout bounds hung paste", async () => {
    const clock = createFakeClock();
    const client = createFakeClient({
      execute: async (env) => ({
        v: 1,
        turnId: env.turnId,
        actionId: env.actionId,
        state: "authorized_local_callback",
        code: "paste_authorized",
        targetAlias: "pk",
      }),
    });

    const target = Object.freeze({
      kind: "win32-notepad-strict",
      appName: "Notepad",
      documentTitle: "notes.txt",
    });
    let resolvePaste;
    let observedSignal;
    const selectionManager = {
      pasteStrictDesktopTarget: (_target, _text, { signal }) => {
        observedSignal = signal;
        return new Promise((resolve) => {
          resolvePaste = (val) => resolve(val);
        });
      },
    };

    const emitted = [];
    const controller = new DesktopActionController({
      platform: "win32",
      selectionManager,
      client,
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      onStateChange: (s) => emitted.push(s),
      ...clock,
    });

    // 1. Live Escape during pre-dispatch foreground wait -> no premature uncertain emit; single failed/cancelled_before_dispatch on HUD & Board
    const b1 = controller.beginTurn({ webContentsId: 41, capturedTarget: target });
    const p1 = await controller.proposeAction({
      turnId: b1.turnId,
      webContentsId: 41,
      intent: { kind: "paste_here", text: "PRE-DISPATCH-CANCEL" },
    });
    const r1Promise = controller.requestApproval({
      turnId: b1.turnId,
      actionId: p1.state.actionId,
      webContentsId: 41,
    });
    await new Promise((r) => setImmediate(r));
    emitted.length = 0;

    await controller.cancelTurn({
      turnId: b1.turnId,
      webContentsId: 41,
      reason: "user_cancelled",
    });
    assert.equal(observedSignal.aborted, true);
    assert.deepEqual(emitted, [], "no false uncertain emitted before pasteStrictDesktopTarget reports dispatch");

    resolvePaste({
      status: "failed",
      evidenceCode: "cancelled_before_dispatch",
      dispatched: false,
    });
    const r1 = await r1Promise;
    assert.equal(r1.ok, false);
    assert.equal(r1.state.state, "failed");
    assert.equal(r1.state.code, "cancelled_before_dispatch");
    assert.equal(r1.state.evidenceCode, "cancelled_before_dispatch");
    assert.equal(emitted.length, 1, "single terminal HUD emission");
    assert.equal(emitted[0].state, "failed");
    const finish1 = client.calls.find((c) => c.phase === "finish" && c.turnId === b1.turnId);
    assert.equal(finish1.outcome, "failed");
    assert.equal(finish1.evidenceCode, "cancelled_before_dispatch");

    // 2. Live Escape mid-paste where helper already dispatched and returned verified -> uncertain/cancelled_after_dispatch (never paired with notepad_paste_verified)
    const b2 = controller.beginTurn({ webContentsId: 41, capturedTarget: target });
    const p2 = await controller.proposeAction({
      turnId: b2.turnId,
      webContentsId: 41,
      intent: { kind: "paste_here", text: "POST-DISPATCH-CANCEL" },
    });
    const r2Promise = controller.requestApproval({
      turnId: b2.turnId,
      actionId: p2.state.actionId,
      webContentsId: 41,
    });
    await new Promise((r) => setImmediate(r));
    emitted.length = 0;

    await controller.cancelTurn({
      turnId: b2.turnId,
      webContentsId: 41,
      reason: "user_cancelled",
    });
    resolvePaste({
      status: "verified",
      evidenceCode: "notepad_paste_verified",
      dispatched: true,
    });
    const r2 = await r2Promise;
    assert.equal(r2.ok, false);
    assert.equal(r2.state.state, "uncertain");
    assert.equal(r2.state.evidenceCode, "cancelled_after_dispatch");
    assert.notEqual(r2.state.evidenceCode, "notepad_paste_verified");
    assert.equal(emitted.length, 1);
    const finish2 = client.calls.find((c) => c.phase === "finish" && c.turnId === b2.turnId);
    assert.equal(finish2.outcome, "uncertain");
    assert.equal(finish2.evidenceCode, "cancelled_after_dispatch");

    // 3. Execution timeout while paste hangs -> HUD reaches uncertain immediately and late verified paste cannot upgrade or double-emit
    const b3 = controller.beginTurn({ webContentsId: 41, capturedTarget: target });
    const p3 = await controller.proposeAction({
      turnId: b3.turnId,
      webContentsId: 41,
      intent: { kind: "paste_here", text: "HUNG-PASTE" },
    });
    const r3Promise = controller.requestApproval({
      turnId: b3.turnId,
      actionId: p3.state.actionId,
      webContentsId: 41,
    });
    await new Promise((r) => setImmediate(r));
    emitted.length = 0;

    clock.advance(EXECUTION_TIMEOUT_MS + 1);
    await new Promise((r) => setImmediate(r));
    assert.equal(observedSignal.aborted, true);
    assert.equal(controller.getPublicState().state, "uncertain");
    assert.equal(controller.getPublicState().code, "execution_timeout");
    assert.equal(emitted.length, 1);

    emitted.length = 0;
    resolvePaste({
      status: "verified",
      evidenceCode: "notepad_paste_verified",
      dispatched: true,
    });
    const r3 = await r3Promise;
    assert.equal(r3.ok, false);
    assert.equal(controller.getPublicState().state, "uncertain");
    assert.equal(controller.getPublicState().code, "execution_timeout");
    assert.deepEqual(emitted, [], "no second terminal emission or upgrade after timeout");
    const finish3 = client.calls.find((c) => c.phase === "finish" && c.turnId === b3.turnId);
    assert.equal(finish3.outcome, "uncertain");
    assert.equal(finish3.evidenceCode, "execution_timeout");
  });

  it("sends best-effort phase:cancel when prepare settles on an already-invalidated turn without touching newer turn", async () => {
    const clock = createFakeClock();
    let resolvePrepare;
    const client = createFakeClient({
      prepare: (env) =>
        new Promise((resolve) => {
          resolvePrepare = () =>
            resolve({
              v: 1,
              turnId: env.turnId,
              actionId: env.actionId,
              state: "prepared",
              code: "prepared",
              targetAlias: "pk",
            });
        }),
    });

    const emitted = [];
    const controller = new DesktopActionController({
      platform: "win32",
      client,
      onStateChange: (s) => emitted.push(s),
      ...clock,
    });

    const b1 = controller.beginTurn({ webContentsId: 51 });
    const propPromise = controller.proposeAction({
      turnId: b1.turnId,
      webContentsId: 51,
      intent: { kind: "terminal_recipe", recipe: "openwhispr_git_status" },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(typeof resolvePrepare, "function");

    // Invalidate Turn 1 while prepare is in flight, then start Turn 2
    await controller.cancelTurn({
      turnId: b1.turnId,
      webContentsId: 51,
      reason: "user_cancelled",
    });
    const b2 = controller.beginTurn({ webContentsId: 51 });
    emitted.length = 0;

    resolvePrepare();
    const propRes = await propPromise;
    assert.equal(propRes.ok, false);
    assert.equal(propRes.code, "user_cancelled");

    const cancelCalls = client.calls.filter(
      (c) => c.phase === "cancel" && c.turnId === b1.turnId
    );
    assert.equal(cancelCalls.length, 1, "orphaned prepared action cancelled on bridge");
    assert.equal(cancelCalls[0].reason, "user_cancelled");
    assert.equal(controller.getPublicState().turnId, b2.turnId);
    assert.equal(controller.getPublicState().state, "captured");
    assert.deepEqual(emitted, []);
  });

  it("revokes active turn on subscriber change even when policyManager omits epoch/revision", () => {
    const listeners = new Set();
    let state = { managed: true, resolved: true, agentAllowed: true, localOnly: false };
    const controller = new DesktopActionController({
      platform: "win32",
      policyManager: {
        getState: () => state,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
      client: createFakeClient(),
    });

    const begin = controller.beginTurn({ webContentsId: 61 });
    assert.equal(controller.beginPlanning({ turnId: begin.turnId, webContentsId: 61 }).ok, true);
    // Read-only policy status calls do not bump subscriber epoch
    assert.equal(controller.getPlannerPolicyStatus({ remoteModel: false }).allowed, true);
    assert.equal(controller.getPublicState().state, "planning");

    state = { managed: true, resolved: true, agentAllowed: true, localOnly: true };
    for (const fn of listeners) fn();
    assert.equal(controller.getPublicState().state, "cancelled");
    assert.equal(controller.getPublicState().code, "policy_revoked");
  });
});
