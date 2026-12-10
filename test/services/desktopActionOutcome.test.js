import { describe, it } from "node:test";
import assert from "node:assert/strict";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { DesktopActionExecutor } from "C:/dev/Infra/pk-suite/src/desktop-actions/executor.ts";

const require = createRequire(import.meta.url);
const { DesktopActionController } = require("../../src/helpers/desktopActionController.js");
import {
  formatShortActionId,
  formatDesktopActionOutcome,
} from "../../src/services/desktopActionPlanner.ts";

// The same complete UUID -> short ID fixture lives in pk-suite's
// tests/desktop-actions.test.ts so the HUD suffix and the Agent Board message
// always name the same action.
const FIXTURE_ACTION_ID = "3f2b8c1e-9a4d-4e7b-8c2f-1d0e5a6b7c8d";
const FIXTURE_SHORT_ID = "0e5a6b7c8d";

describe("desktop action short ID parity with pk-suite", () => {
  it("mirrors pk-suite formatShortActionId exactly", () => {
    assert.equal(formatShortActionId(FIXTURE_ACTION_ID), FIXTURE_SHORT_ID);
    assert.equal(formatShortActionId("a:b/c d"), "abcd");
    assert.equal(formatShortActionId("::::"), "unknown");
    assert.equal(formatShortActionId("abc_def-ghijklmnop"), "ghijklmnop".slice(-10));
  });

  it("every HUD receipt uses the pk-suite short ID", () => {
    const base = {
      turnId: "t",
      actionId: FIXTURE_ACTION_ID,
      code: null,
      targetAlias: "pk",
      evidenceCode: "device_status_ok",
      boardStatus: "logged",
      preview: null,
      requiresApproval: false,
    };
    for (const state of [
      "verified",
      "denied",
      "cancelled",
      "uncertain",
      "unavailable",
      "failed",
      "waiting-for-user",
      "executing",
    ]) {
      const text = formatDesktopActionOutcome({ ...base, state });
      assert.match(text, new RegExp(`\\(${FIXTURE_SHORT_ID}\\)`), state);
      assert.doesNotMatch(text, /3f2b8c1e/, state);
    }
  });

  it("keeps the not-logged and unknown suffixes distinct", () => {
    const base = {
      state: "verified",
      turnId: "t",
      actionId: FIXTURE_ACTION_ID,
      code: null,
      targetAlias: "pk",
      evidenceCode: "device_status_ok",
      preview: null,
      requiresApproval: false,
    };
    assert.match(
      formatDesktopActionOutcome({ ...base, boardStatus: "not_logged" }),
      /\[Activity not logged to Agent Board\]$/
    );
    assert.match(
      formatDesktopActionOutcome({ ...base, boardStatus: "log_unknown" }),
      /\[Agent Board logging status unknown\]$/
    );
    assert.doesNotMatch(formatDesktopActionOutcome({ ...base, boardStatus: "logged" }), /\[/);
  });

  it("passes real pk-suite executor 401 and post-submit timeout receipts through DesktopActionController and formatDesktopActionOutcome", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-board-refusal-"));
    try {
      // 1. HTTP 401 refusal -> not_logged, visible suffix, exactly 1 attempt, no retry
      let calls401 = 0;
      const exec401 = new DesktopActionExecutor({
        ledgerPath: path.join(tmpDir, "ledger-401.json"),
        probeDcRemoteFn: async () => ({
          id: "dc-remote",
          label: "Desktop-Commander-Remote",
          status: "ok",
          detail: "ready",
        }),
        boardConfig: {
          boardUrl: "https://agentboard.artificialgarden.org",
          token: "synthetic-refusal-token",
          fetchFn: async () => {
            calls401 += 1;
            return new Response(JSON.stringify({ error: "unauthorized" }), {
              status: 401,
              headers: { "Content-Type": "application/json" },
            });
          },
        },
      });
      const controller401 = new DesktopActionController({
        platform: "win32",
        client: {
          getConfigStatus: () => ({ ready: true }),
          callEnvelope: (env) => exec401.handleEnvelope(env),
        },
      });
      const began401 = controller401.beginTurn({ webContentsId: 7 });
      assert.equal(began401.ok, true);
      const plan401 = controller401.beginPlanning({ turnId: began401.turnId, webContentsId: 7 });
      assert.equal(plan401.ok, true);
      const prop401 = await controller401.proposeAction({
        turnId: began401.turnId,
        webContentsId: 7,
        intent: { kind: "device_status", device: "pk" },
      });
      assert.equal(prop401.ok, true);
      assert.equal(prop401.state.state, "verified");
      assert.equal(prop401.state.boardStatus, "not_logged");
      assert.equal(calls401, 1);
      const rendered401 = formatDesktopActionOutcome(prop401.state);
      assert.match(rendered401, /\[Activity not logged to Agent Board\]$/);
      assert.match(
        rendered401,
        new RegExp(`\\(${formatShortActionId(prop401.state.actionId)}\\)`)
      );
      await controller401.dispose();

      // 2. Timeout after submission -> log_unknown (NOT not_logged), visible suffix, 1 attempt, no retry
      let callsTimeout = 0;
      const execTimeout = new DesktopActionExecutor({
        ledgerPath: path.join(tmpDir, "ledger-timeout.json"),
        probeDcRemoteFn: async () => ({
          id: "dc-remote",
          label: "Desktop-Commander-Remote",
          status: "ok",
          detail: "ready",
        }),
        boardConfig: {
          boardUrl: "https://agentboard.artificialgarden.org",
          token: "synthetic-timeout-token",
          timeoutMs: 40,
          fetchFn: async (_input, init) => {
            callsTimeout += 1;
            return await new Promise((_resolve, reject) => {
              const sig = init?.signal;
              if (!sig || sig.aborted) {
                reject(new DOMException("Timed out", "TimeoutError"));
                return;
              }
              sig.addEventListener(
                "abort",
                () => reject(new DOMException("Timed out", "TimeoutError")),
                { once: true }
              );
            });
          },
        },
      });
      const controllerTimeout = new DesktopActionController({
        platform: "win32",
        client: {
          getConfigStatus: () => ({ ready: true }),
          callEnvelope: (env) => execTimeout.handleEnvelope(env),
        },
      });
      const beganTo = controllerTimeout.beginTurn({ webContentsId: 8 });
      assert.equal(beganTo.ok, true);
      controllerTimeout.beginPlanning({ turnId: beganTo.turnId, webContentsId: 8 });
      const propTo = await controllerTimeout.proposeAction({
        turnId: beganTo.turnId,
        webContentsId: 8,
        intent: { kind: "device_status", device: "pk" },
      });
      assert.equal(propTo.ok, true);
      assert.equal(propTo.state.state, "verified");
      assert.equal(propTo.state.boardStatus, "log_unknown");
      assert.notEqual(propTo.state.boardStatus, "not_logged");
      assert.equal(callsTimeout, 1);
      const renderedTo = formatDesktopActionOutcome(propTo.state);
      assert.match(renderedTo, /\[Agent Board logging status unknown\]$/);
      await controllerTimeout.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
