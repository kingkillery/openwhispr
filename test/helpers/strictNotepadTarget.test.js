"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");

const selectionManagerPath = require.resolve("../../src/helpers/selectionManager");
const debugLoggerStub = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  trace: () => {},
  log: () => {},
  error: () => {},
};

const originalLoad = Module._load;

function loadSelectionManager({ spawn } = {}) {
  delete require.cache[selectionManagerPath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "electron") {
      return { clipboard: { readText: () => "", writeText: () => {} } };
    }
    if (request === "./debugLogger") {
      return debugLoggerStub;
    }
    if (request === "child_process" && spawn) {
      return { ...childProcess, spawn };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require("../../src/helpers/selectionManager");
  } finally {
    Module._load = originalLoad;
  }
}

const SelectionManager = loadSelectionManager();

const VALID_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const OTHER_SHA256 = "a".repeat(64);

function makeRawSnapshot(overrides = {}) {
  return {
    schema: "STRICT_NOTEPAD_V1",
    exeBasename: "notepad.exe",
    hwnd: "19923456",
    editorHwnd: "19923999",
    editorClass: "RichEditD2DPT",
    pid: 4242,
    processStartTime: "133750000000000000",
    editorRuntimeId: "42-19923999",
    documentRuntimeId: "tab:42-19923456-1",
    editable: true,
    isPassword: false,
    isReadOnly: false,
    selectionCollapsed: true,
    caretOffset: 5,
    textLength: 12,
    valueSha256: VALID_SHA256,
    documentTitle: "notes.txt",
    ...overrides,
  };
}

function makeClipboardSpy() {
  const calls = [];
  const spy = {
    calls,
    pasteText: async (...args) => {
      calls.push({ method: "pasteText", args });
      throw new Error("pasteText must never be called in strict mode");
    },
    _pasteText: async (...args) => {
      calls.push({ method: "_pasteText", args });
      throw new Error("_pasteText must never be called in strict mode");
    },
    writeText: (...args) => {
      calls.push({ method: "writeText", args });
      throw new Error("writeText must never be called in strict mode");
    },
    _writeClipboardTextAll: (...args) => {
      calls.push({ method: "_writeClipboardTextAll", args });
      throw new Error("_writeClipboardTextAll must never be called in strict mode");
    },
    _saveClipboard: (...args) => {
      calls.push({ method: "_saveClipboard", args });
      throw new Error("_saveClipboard must never be called in strict mode");
    },
    _snapshotClipboard: (...args) => {
      calls.push({ method: "_snapshotClipboard", args });
      throw new Error("_snapshotClipboard must never be called in strict mode");
    },
    _readClipboardTextAll: (...args) => {
      calls.push({ method: "_readClipboardTextAll", args });
      throw new Error("_readClipboardTextAll must never be called in strict mode");
    },
    _restoreClipboard: (...args) => {
      calls.push({ method: "_restoreClipboard", args });
      throw new Error("_restoreClipboard must never be called in strict mode");
    },
  };
  return spy;
}

function parseLenDelimited(text) {
  const lines = text.split("\n");
  assert.equal(lines[lines.length - 1], "", "payload must end with trailing newline");
  const header = lines[0];
  const fields = [];
  for (let i = 1; i < lines.length - 1; i++) {
    const line = lines[i];
    const colon = line.indexOf(":");
    assert.ok(colon > 0, `expected <len>:<val> line, got: ${line}`);
    const len = Number(line.slice(0, colon));
    const val = line.slice(colon + 1);
    assert.equal(Buffer.byteLength(val, "utf8"), len, `length mismatch on field ${i}`);
    fields.push(val);
  }
  return { header, fields };
}

function makeManager({
  platform = "win32",
  binary = { command: "C:\\openwhispr\\resources\\bin\\windows-text-monitor.exe", args: [] },
  spawnHandler,
} = {}) {
  const spawns = [];
  const clipboardManager = makeClipboardSpy();
  const textEditMonitor = {
    resolveBinary: () => (typeof binary === "function" ? binary() : binary),
  };
  const manager = new SelectionManager({
    clipboardManager,
    textEditMonitor,
    platform,
    _spawnStrictHelper: async (binaryPath, args, options) => {
      spawns.push({ binaryPath, args: [...args], options: { ...options } });
      if (spawnHandler) {
        return spawnHandler(binaryPath, args, options, spawns.length);
      }
      if (args[0] === "--strict-notepad-capabilities") {
        return { status: 0, stdout: "STRICT_NOTEPAD_V1\n", timedOut: false, error: null };
      }
      return { status: 0, stdout: "null\n", timedOut: false, error: null };
    },
  });
  return { manager, spawns, clipboardManager };
}

describe("Strict Notepad target capture and insertion", () => {
  it("fails closed when binary is missing, stale, or platform is not win32", async () => {
    // Missing binary
    const missing = makeManager({ binary: null });
    assert.equal(await missing.manager.captureStrictDesktopTarget(), null);
    assert.equal(missing.spawns.length, 0);

    // Non-win32 platform
    const mac = makeManager({ platform: "darwin" });
    assert.equal(await mac.manager.captureStrictDesktopTarget(), null);
    assert.equal(mac.spawns.length, 0);

    // Stale binary (capabilities mismatch)
    const stale = makeManager({
      spawnHandler: async (_bin, args) => {
        if (args[0] === "--strict-notepad-capabilities") {
          return { status: 0, stdout: "LEGACY_MONITOR\n", timedOut: false, error: null };
        }
        throw new Error("should not spawn capture/insert on stale binary");
      },
    });
    assert.equal(await stale.manager.captureStrictDesktopTarget(), null);
    assert.deepEqual(stale.spawns.map((s) => s.args[0]), ["--strict-notepad-capabilities"]);

    const fakeValidTarget = Object.freeze({
      kind: "win32-notepad-strict",
      appName: "Notepad",
      exeName: "notepad.exe",
      documentTitle: "notes.txt",
      hwnd: "19923456",
      editorHwnd: "19923999",
      editorClass: "Edit",
      pid: 4242,
      processStartTime: "133750000000000000",
      editorRuntimeId: "42-19923999",
      documentRuntimeId: "doc:19923456:19923999:42-19923999",
      caretOffset: 0,
      textLength: 0,
      valueSha256: VALID_SHA256,
    });
    const pasteRes = await stale.manager.pasteStrictDesktopTarget(fakeValidTarget, "hello");
    assert.deepEqual(pasteRes, {
      status: "failed",
      evidenceCode: "target_unavailable",
      dispatched: false,
    });
    assert.equal(
      stale.spawns.filter((s) => s.args[0] === "--strict-notepad-insert").length,
      0
    );
    assert.equal(stale.clipboardManager.calls.length, 0);
  });

  it("caches verified binary capability per binary path and re-verifies if binary path changes", async () => {
    let currentPath = "C:\\bin\\v1\\windows-text-monitor.exe";
    const { manager, spawns } = makeManager({
      binary: () => ({ command: currentPath, args: [] }),
      spawnHandler: async (_bin, args) => {
        if (args[0] === "--strict-notepad-capabilities") {
          return { status: 0, stdout: "STRICT_NOTEPAD_V1\n", timedOut: false, error: null };
        }
        return { status: 0, stdout: JSON.stringify(makeRawSnapshot()) + "\n", timedOut: false, error: null };
      },
    });

    const first = await manager.captureStrictDesktopTarget();
    const second = await manager.captureStrictDesktopTarget();
    assert.ok(first && second);
    assert.equal(spawns.filter((s) => s.args[0] === "--strict-notepad-capabilities").length, 1);

    currentPath = "C:\\bin\\v2\\windows-text-monitor.exe";
    const third = await manager.captureStrictDesktopTarget();
    assert.ok(third);
    assert.equal(spawns.filter((s) => s.args[0] === "--strict-notepad-capabilities").length, 2);
  });

  it("rejects wrong app, non-collapsed selection, and invalid or missing identity fields", async () => {
    const invalidCases = [
      ["wrong app (notepad++)", { exeBasename: "notepad++.exe" }],
      ["wrong app (Code.exe)", { exeBasename: "Code.exe" }],
      ["wrong schema", { schema: "STRICT_NOTEPAD_V0" }],
      ["numeric hwnd", { hwnd: 19923456 }],
      ["zero hwnd", { hwnd: "0" }],
      ["missing editorHwnd", { editorHwnd: "" }],
      ["non-decimal processStartTime", { processStartTime: "0x1234" }],
      ["missing pid", { pid: 0 }],
      ["string pid", { pid: "4242" }],
      ["unsupported editorClass", { editorClass: "Chrome_WidgetWin_1" }],
      ["empty editorRuntimeId", { editorRuntimeId: "   " }],
      ["empty documentRuntimeId", { documentRuntimeId: "" }],
      ["not editable", { editable: false }],
      ["password field", { isPassword: true }],
      ["read-only field", { isReadOnly: true }],
      ["non-collapsed selection", { selectionCollapsed: false }],
      ["caret past textLength", { caretOffset: 13, textLength: 12 }],
      ["negative caret", { caretOffset: -1 }],
      ["textLength exceeds 1 MiB", { textLength: 1048577, caretOffset: 0 }],
      ["bad sha256 length", { valueSha256: "abc123" }],
      ["uppercase sha256", { valueSha256: "A".repeat(64) }],
    ];

    for (const [label, overrides] of invalidCases) {
      const { manager } = makeManager({
        spawnHandler: async (_bin, args) => {
          if (args[0] === "--strict-notepad-capabilities") {
            return { status: 0, stdout: "STRICT_NOTEPAD_V1\n", timedOut: false, error: null };
          }
          return {
            status: 0,
            stdout: JSON.stringify(makeRawSnapshot(overrides)) + "\n",
            timedOut: false,
            error: null,
          };
        },
      });
      assert.equal(await manager.captureStrictDesktopTarget(), null, `expected null for: ${label}`);
    }

    // Valid classic Edit and uppercase NOTEPAD.EXE accepted & frozen
    const { manager } = makeManager({
      spawnHandler: async (_bin, args) => {
        if (args[0] === "--strict-notepad-capabilities") {
          return { status: 0, stdout: "STRICT_NOTEPAD_V1\n", timedOut: false, error: null };
        }
        return {
          status: 0,
          stdout:
            JSON.stringify(
              makeRawSnapshot({
                exeBasename: "NOTEPAD.EXE",
                editorClass: "Edit",
                documentRuntimeId: "doc:19923456:19923999:42-19923999",
              })
            ) + "\n",
          timedOut: false,
          error: null,
        };
      },
    });
    const captured = await manager.captureStrictDesktopTarget();
    assert.ok(captured);
    assert.equal(Object.isFrozen(captured), true);
    assert.equal(captured.kind, "win32-notepad-strict");
    assert.equal(captured.exeName, "notepad.exe");
    assert.equal(captured.appName, "Notepad");
    assert.equal(captured.editorClass, "Edit");
  });

  it("blocks with target_changed and zero insert spawns on PID, HWND, start time, tab, caret, or value drift", async () => {
    const driftCases = [
      ["replaced PID", { pid: 9999 }],
      ["replaced HWND", { hwnd: "88888888" }],
      ["replaced editorHwnd", { editorHwnd: "88889999" }],
      ["replaced processStartTime", { processStartTime: "133750000000000099" }],
      ["different tab (documentRuntimeId)", { documentRuntimeId: "tab:42-19923456-2" }],
      ["different editorRuntimeId", { editorRuntimeId: "42-19924000" }],
      ["different editorClass", { editorClass: "Edit" }],
      ["moved caret", { caretOffset: 6 }],
      ["changed textLength", { textLength: 13 }],
      ["changed valueSha256", { valueSha256: OTHER_SHA256 }],
    ];

    for (const [label, drift] of driftCases) {
      let captureCount = 0;
      const { manager, spawns, clipboardManager } = makeManager({
        spawnHandler: async (_bin, args) => {
          if (args[0] === "--strict-notepad-capabilities") {
            return { status: 0, stdout: "STRICT_NOTEPAD_V1\n", timedOut: false, error: null };
          }
          if (args[0] === "--strict-notepad-capture") {
            captureCount++;
            const payload =
              captureCount === 1 ? makeRawSnapshot() : makeRawSnapshot(drift);
            return { status: 0, stdout: JSON.stringify(payload) + "\n", timedOut: false, error: null };
          }
          throw new Error(`--strict-notepad-insert must not be spawned on ${label}`);
        },
      });

      const captured = await manager.captureStrictDesktopTarget();
      assert.ok(captured);

      const res = await manager.pasteStrictDesktopTarget(captured, "closure check");
      assert.deepEqual(
        res,
        { status: "failed", evidenceCode: "target_changed", dispatched: false },
        `expected target_changed for ${label}`
      );
      assert.equal(
        spawns.filter((s) => s.args[0] === "--strict-notepad-insert").length,
        0,
        `zero insert spawns for ${label}`
      );
      assert.equal(clipboardManager.calls.length, 0);
    }
  });

  it("blocks with target_unavailable on non-collapsed selection at Phase 1 recapture with zero insert spawns", async () => {
    let captureCount = 0;
    const { manager, spawns, clipboardManager } = makeManager({
      spawnHandler: async (_bin, args) => {
        if (args[0] === "--strict-notepad-capabilities") {
          return { status: 0, stdout: "STRICT_NOTEPAD_V1\n", timedOut: false, error: null };
        }
        if (args[0] === "--strict-notepad-capture") {
          captureCount++;
          const payload =
            captureCount === 1
              ? makeRawSnapshot()
              : makeRawSnapshot({ selectionCollapsed: false });
          return { status: 0, stdout: JSON.stringify(payload) + "\n", timedOut: false, error: null };
        }
        throw new Error("insert must not run");
      },
    });

    const captured = await manager.captureStrictDesktopTarget();
    const res = await manager.pasteStrictDesktopTarget(captured, "closure check");
    assert.deepEqual(res, {
      status: "failed",
      evidenceCode: "target_unavailable",
      dispatched: false,
    });
    assert.equal(spawns.filter((s) => s.args[0] === "--strict-notepad-insert").length, 0);
    assert.equal(clipboardManager.calls.length, 0);
  });

  it("returns target_changed immediately on wrong_foreground veto and sends WAIT_FG_V1 framing", async () => {
    let captureCount = 0;
    const { manager, spawns, clipboardManager } = makeManager({
      spawnHandler: async (_bin, args) => {
        if (args[0] === "--strict-notepad-capabilities") {
          return { status: 0, stdout: "STRICT_NOTEPAD_V1\n", timedOut: false, error: null };
        }
        if (args[0] === "--strict-notepad-capture") {
          captureCount++;
          if (captureCount === 1) {
            return {
              status: 0,
              stdout: JSON.stringify(makeRawSnapshot()) + "\n",
              timedOut: false,
              error: null,
            };
          }
          return {
            status: 0,
            stdout: JSON.stringify({ schema: "STRICT_NOTEPAD_V1", veto: "wrong_foreground" }) + "\n",
            timedOut: false,
            error: null,
          };
        }
        throw new Error("insert must not run after wrong_foreground veto");
      },
    });

    const captured = await manager.captureStrictDesktopTarget();
    const res = await manager.pasteStrictDesktopTarget(captured, "closure check");
    assert.deepEqual(res, {
      status: "failed",
      evidenceCode: "target_changed",
      dispatched: false,
    });

    const phase1 = spawns.filter((s) => s.args[0] === "--strict-notepad-capture")[1];
    assert.deepEqual(phase1.args, ["--strict-notepad-capture"]);
    assert.equal(phase1.options.timeoutMs, 1300);
    const parsedWait = parseLenDelimited(phase1.options.stdin);
    assert.equal(parsedWait.header, "WAIT_FG_V1");
    assert.deepEqual(parsedWait.fields, [String(process.pid), captured.hwnd]);
    assert.equal(spawns.filter((s) => s.args[0] === "--strict-notepad-insert").length, 0);
    assert.equal(clipboardManager.calls.length, 0);
  });

  it("validates paste text bounds and NUL rejection without spawning", async () => {
    const { manager, spawns } = makeManager({
      spawnHandler: async (_bin, args) => {
        if (args[0] === "--strict-notepad-capabilities") {
          return { status: 0, stdout: "STRICT_NOTEPAD_V1\n", timedOut: false, error: null };
        }
        return {
          status: 0,
          stdout: JSON.stringify(makeRawSnapshot()) + "\n",
          timedOut: false,
          error: null,
        };
      },
    });
    const captured = await manager.captureStrictDesktopTarget();
    const beforeSpawns = spawns.length;

    for (const badText of ["", "a".repeat(2001), "hi\0there", null]) {
      const res = await manager.pasteStrictDesktopTarget(captured, badText);
      assert.deepEqual(res, {
        status: "failed",
        evidenceCode: "target_unavailable",
        dispatched: false,
      });
    }
    assert.equal(spawns.length, beforeSpawns);
  });

  it("handles abort before capture, abort right before insert, and abort after insert dispatch", async () => {
    const baseSnapshot = makeRawSnapshot();

    // 1. Pre-aborted signal -> zero spawns
    const pre = makeManager({
      spawnHandler: async () => {
        throw new Error("should not spawn when already aborted");
      },
    });
    const preCtrl = new AbortController();
    preCtrl.abort("user_cancelled");
    const preTarget = Object.freeze({
      kind: "win32-notepad-strict",
      appName: "Notepad",
      exeName: "notepad.exe",
      documentTitle: baseSnapshot.documentTitle,
      hwnd: baseSnapshot.hwnd,
      editorHwnd: baseSnapshot.editorHwnd,
      editorClass: baseSnapshot.editorClass,
      pid: baseSnapshot.pid,
      processStartTime: baseSnapshot.processStartTime,
      editorRuntimeId: baseSnapshot.editorRuntimeId,
      documentRuntimeId: baseSnapshot.documentRuntimeId,
      caretOffset: baseSnapshot.caretOffset,
      textLength: baseSnapshot.textLength,
      valueSha256: baseSnapshot.valueSha256,
    });
    const preRes = await pre.manager.pasteStrictDesktopTarget(preTarget, "hi", {
      signal: preCtrl.signal,
    });
    assert.deepEqual(preRes, {
      status: "failed",
      evidenceCode: "cancelled_before_dispatch",
      dispatched: false,
    });
    assert.equal(pre.spawns.length, 0);

    // 2. Abort fires during Phase 1 capture -> zero insert spawns
    const midCtrl = new AbortController();
    let midCaptureCalls = 0;
    const mid = makeManager({
      spawnHandler: async (_bin, args) => {
        if (args[0] === "--strict-notepad-capabilities") {
          return { status: 0, stdout: "STRICT_NOTEPAD_V1\n", timedOut: false, error: null };
        }
        if (args[0] === "--strict-notepad-capture") {
          midCaptureCalls++;
          if (midCaptureCalls === 2) {
            midCtrl.abort("user_cancelled");
          }
          return {
            status: 0,
            stdout: JSON.stringify(baseSnapshot) + "\n",
            timedOut: false,
            error: null,
          };
        }
        throw new Error("insert must not spawn when aborted right before Phase 2");
      },
    });
    const midTarget = await mid.manager.captureStrictDesktopTarget();
    const midRes = await mid.manager.pasteStrictDesktopTarget(midTarget, "hi", {
      signal: midCtrl.signal,
    });
    assert.deepEqual(midRes, {
      status: "failed",
      evidenceCode: "cancelled_before_dispatch",
      dispatched: false,
    });
    assert.equal(mid.spawns.filter((s) => s.args[0] === "--strict-notepad-insert").length, 0);

    // 3. Abort fires AFTER Phase 2 insert has already spawned -> does NOT claim cancelled_before_dispatch
    const postCtrl = new AbortController();
    const post = makeManager({
      spawnHandler: async (_bin, args) => {
        if (args[0] === "--strict-notepad-capabilities") {
          return { status: 0, stdout: "STRICT_NOTEPAD_V1\n", timedOut: false, error: null };
        }
        if (args[0] === "--strict-notepad-capture") {
          return {
            status: 0,
            stdout: JSON.stringify(baseSnapshot) + "\n",
            timedOut: false,
            error: null,
          };
        }
        if (args[0] === "--strict-notepad-insert") {
          postCtrl.abort("user_cancelled");
          return {
            status: 0,
            stdout:
              JSON.stringify({
                schema: "STRICT_NOTEPAD_V1",
                status: "verified",
                evidenceCode: "notepad_paste_verified",
                dispatched: true,
              }) + "\n",
            timedOut: false,
            error: null,
          };
        }
        throw new Error("unexpected args");
      },
    });
    const postTarget = await post.manager.captureStrictDesktopTarget();
    const postRes = await post.manager.pasteStrictDesktopTarget(postTarget, "hi", {
      signal: postCtrl.signal,
    });
    assert.deepEqual(postRes, {
      status: "verified",
      evidenceCode: "notepad_paste_verified",
      dispatched: true,
    });
  });

  it("reports uncertain with dispatched:true on timeout or invalid JSON after dispatch", async () => {
    const failureOutputs = [
      { status: null, stdout: "", timedOut: true, error: null },
      { status: 0, stdout: "not-json\n", timedOut: false, error: null },
      {
        status: 0,
        stdout: JSON.stringify({ schema: "WRONG", status: "verified", evidenceCode: "ok", dispatched: true }),
        timedOut: false,
        error: null,
      },
    ];

    for (const insertOutput of failureOutputs) {
      const { manager, clipboardManager } = makeManager({
        spawnHandler: async (_bin, args) => {
          if (args[0] === "--strict-notepad-capabilities") {
            return { status: 0, stdout: "STRICT_NOTEPAD_V1\n", timedOut: false, error: null };
          }
          if (args[0] === "--strict-notepad-capture") {
            return {
              status: 0,
              stdout: JSON.stringify(makeRawSnapshot()) + "\n",
              timedOut: false,
              error: null,
            };
          }
          return insertOutput;
        },
      });
      const captured = await manager.captureStrictDesktopTarget();
      const res = await manager.pasteStrictDesktopTarget(captured, "hello");
      assert.deepEqual(res, {
        status: "uncertain",
        evidenceCode: "notepad_paste_postcondition_unverified",
        dispatched: true,
      });
      assert.equal(clipboardManager.calls.length, 0);
    }
  });

  it("verifies successful strict insertion with exact length-delimited stdin and zero clipboard writes", async () => {
    const textToInsert = "Line 1\nLine 2 — closure ✓";
    const { manager, spawns, clipboardManager } = makeManager({
      spawnHandler: async (_bin, args) => {
        if (args[0] === "--strict-notepad-capabilities") {
          return { status: 0, stdout: "STRICT_NOTEPAD_V1\n", timedOut: false, error: null };
        }
        if (args[0] === "--strict-notepad-capture") {
          return {
            status: 0,
            stdout: JSON.stringify(makeRawSnapshot()) + "\n",
            timedOut: false,
            error: null,
          };
        }
        if (args[0] === "--strict-notepad-insert") {
          return {
            status: 0,
            stdout:
              JSON.stringify({
                schema: "STRICT_NOTEPAD_V1",
                status: "verified",
                evidenceCode: "notepad_paste_verified",
                dispatched: true,
              }) + "\n",
            timedOut: false,
            error: null,
          };
        }
        throw new Error(`unexpected args: ${args.join(" ")}`);
      },
    });

    const captured = await manager.captureStrictDesktopTarget();
    assert.ok(captured);
    const res = await manager.pasteStrictDesktopTarget(captured, textToInsert);
    assert.deepEqual(res, {
      status: "verified",
      evidenceCode: "notepad_paste_verified",
      dispatched: true,
    });

    // Zero clipboard reads/writes/pastes
    assert.equal(clipboardManager.calls.length, 0);

    // Exact insert argv and stdin framing
    const insertSpawn = spawns.find((s) => s.args[0] === "--strict-notepad-insert");
    assert.ok(insertSpawn);
    assert.deepEqual(insertSpawn.args, ["--strict-notepad-insert"]);
    assert.equal(insertSpawn.options.timeoutMs, 2500);
    const parsedInsert = parseLenDelimited(insertSpawn.options.stdin);
    assert.equal(parsedInsert.header, "STRICT_NOTEPAD_INSERT_V1");
    assert.deepEqual(parsedInsert.fields, [
      String(process.pid),
      captured.hwnd,
      captured.editorHwnd,
      String(captured.pid),
      captured.processStartTime,
      captured.editorClass,
      captured.editorRuntimeId,
      captured.documentRuntimeId,
      String(captured.caretOffset),
      String(captured.textLength),
      captured.valueSha256,
      Buffer.from(textToInsert, "utf8").toString("base64"),
    ]);
  });

  it("default strict helper spawner uses windowsHide:true, shell:false, pipes stdin, caps stdout at 64 KiB, and kills on timeout", async () => {
    const recordedCalls = [];
    let mode = "ok";

    const fakeSpawn = (cmd, args, opts) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      const written = [];
      let stdinEnded = false;
      child.stdin = new EventEmitter();
      child.stdin.write = (data) => {
        written.push(data);
        return true;
      };
      child.stdin.end = () => {
        stdinEnded = true;
      };
      let killed = false;
      child.kill = () => {
        killed = true;
      };
      recordedCalls.push({
        cmd,
        args,
        opts,
        get written() {
          return written.join("");
        },
        get stdinEnded() {
          return stdinEnded;
        },
        get killed() {
          return killed;
        },
      });

      if (mode === "ok") {
        setImmediate(() => {
          child.stdout.emit("data", Buffer.from("STRICT_NOTEPAD_V1\n", "utf8"));
          child.emit("close", 0);
        });
      } else if (mode === "cap") {
        setImmediate(() => {
          child.stdout.emit("data", Buffer.alloc(70 * 1024, "x"));
          child.emit("close", 0);
        });
      }
      // mode === "timeout" leaves child open until timeout kills it
      return child;
    };

    const MockedSelectionManager = loadSelectionManager({ spawn: fakeSpawn });
    const manager = new MockedSelectionManager({
      clipboardManager: makeClipboardSpy(),
      textEditMonitor: { resolveBinary: () => "C:\\bin\\windows-text-monitor.exe" },
      platform: "win32",
    });

    const okRes = await manager._defaultSpawnStrictHelper(
      "C:\\bin\\windows-text-monitor.exe",
      ["--strict-notepad-capabilities"],
      { stdin: "PING\n", timeoutMs: 500 }
    );
    assert.equal(okRes.status, 0);
    assert.equal(okRes.timedOut, false);
    assert.equal(okRes.stdout, "STRICT_NOTEPAD_V1\n");
    assert.deepEqual(recordedCalls[0].opts, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });
    assert.equal(recordedCalls[0].written, "PING\n");
    assert.equal(recordedCalls[0].stdinEnded, true);

    mode = "cap";
    const capRes = await manager._defaultSpawnStrictHelper(
      "C:\\bin\\windows-text-monitor.exe",
      ["--strict-notepad-capture"],
      { stdin: "", timeoutMs: 500 }
    );
    assert.equal(Buffer.byteLength(capRes.stdout, "utf8"), 64 * 1024);

    mode = "timeout";
    const toRes = await manager._defaultSpawnStrictHelper(
      "C:\\bin\\windows-text-monitor.exe",
      ["--strict-notepad-insert"],
      { stdin: "", timeoutMs: 25 }
    );
    assert.equal(toRes.timedOut, true);
    assert.equal(toRes.status, null);
    assert.equal(recordedCalls[2].killed, true);
  });
});
