"use strict";

const { ipcMain } = require("electron");
const { isFromWindow } = require("./ipcSender");

function isAllowedRendererOrigin(urlString) {
  if (typeof urlString !== "string" || !urlString) return false;
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol === "file:") return true;
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function validateWindowTopFrame(event, win) {
  if (!win || win.isDestroyed?.()) {
    return { ok: false, code: "agent_window_unavailable" };
  }
  if (event?.sender !== win.webContents) {
    return { ok: false, code: "unauthorized_window" };
  }
  if (
    (event.senderFrame && event.sender?.mainFrame && event.senderFrame !== event.sender.mainFrame) ||
    !isFromWindow(event, win)
  ) {
    return { ok: false, code: "nested_frame_rejected" };
  }
  const frameUrl = event.senderFrame?.url || event.sender?.getURL?.() || "";
  if (!isAllowedRendererOrigin(frameUrl)) {
    return { ok: false, code: "unauthorized_origin" };
  }
  return { ok: true, webContentsId: event.sender?.id ?? null };
}

function validateAssistantSender(event, agentWindowManager) {
  return validateWindowTopFrame(event, agentWindowManager?.window);
}

function validateAssistantOrSettingsSender(event, { agentWindowManager, getSettingsWindow } = {}) {
  const assistantWin = agentWindowManager?.window;
  const settingsWin = typeof getSettingsWindow === "function" ? getSettingsWindow() : null;
  const candidates = [assistantWin, settingsWin].filter((win) => win && !win.isDestroyed?.());
  if (candidates.length === 0) {
    return { ok: false, code: "trusted_window_unavailable" };
  }
  const matched = candidates.find((win) => event?.sender === win.webContents);
  if (!matched) {
    return { ok: false, code: "unauthorized_window" };
  }
  return validateWindowTopFrame(event, matched);
}

function queryOmpkPlannerPolicy(desktopActionController) {
  if (typeof desktopActionController?.getPlannerPolicyStatus !== "function") {
    return { allowed: false, reason: "policy_unavailable", epoch: 0 };
  }
  const status = desktopActionController.getPlannerPolicyStatus({ remoteModel: true });
  if (!status || typeof status !== "object") {
    return { allowed: false, reason: "policy_unavailable", epoch: 0 };
  }
  const allowed = status.allowed === true;
  return {
    allowed,
    reason: allowed
      ? null
      : typeof status.reason === "string" && status.reason
        ? status.reason
        : "policy_blocked",
    epoch: typeof status.epoch === "number" ? status.epoch : 0,
  };
}

function registerDesktopActionIpc({
  desktopActionController,
  agentWindowManager,
  ompkSidecarClient,
  getSettingsWindow,
  ipcMain: customIpcMain,
}) {
  const targetIpcMain = customIpcMain || ipcMain;
  if (!desktopActionController || !targetIpcMain) return;

  targetIpcMain.handle("desktop-action-get-state", (event) => {
    const check = validateAssistantSender(event, agentWindowManager);
    if (!check.ok) return { ok: false, code: check.code };
    return { ok: true, state: desktopActionController.getPublicState() };
  });

  targetIpcMain.handle("desktop-action-get-config", (event) => {
    const sender = validateAssistantOrSettingsSender(event, {
      agentWindowManager,
      getSettingsWindow,
    });
    if (!sender.ok) {
      return {
        ok: false,
        code: sender.code,
        error: "Unauthorized window.",
        platformSupported: false,
        bridgeReady: false,
        bridgeMissing: [],
        ompkRestrictedAvailable: false,
        ompkSidecarReady: false,
        ompkPlanAllowed: false,
        ompkPlanReason: sender.code,
      };
    }
    const bridgeStatus = desktopActionController.client?.getConfigStatus?.() || {
      ready: false,
      missing: ["client"],
    };
    const ompkPolicy = queryOmpkPlannerPolicy(desktopActionController);
    return {
      ok: true,
      platformSupported: process.platform === "win32",
      bridgeReady: Boolean(bridgeStatus.ready),
      bridgeMissing: bridgeStatus.missing || [],
      ompkRestrictedAvailable: Boolean(desktopActionController.ompkPlannerRunner),
      ompkSidecarReady: Boolean(ompkSidecarClient?.getConfigStatus?.().ready),
      ompkPlanAllowed: ompkPolicy.allowed,
      ompkPlanReason: ompkPolicy.reason,
    };
  });

  targetIpcMain.handle("desktop-action-list-ompk-models", async (event, payload) => {
    const sender = validateAssistantOrSettingsSender(event, {
      agentWindowManager,
      getSettingsWindow,
    });
    if (!sender.ok) return { ok: false, code: sender.code, models: [], error: "Unauthorized window." };
    const ompkPolicy = queryOmpkPlannerPolicy(desktopActionController);
    if (!ompkPolicy.allowed) {
      return {
        ok: false,
        code: ompkPolicy.reason || "policy_blocked",
        models: [],
        error: "Restricted OMPK planner is blocked by policy.",
      };
    }
    if (!ompkSidecarClient?.getConfigStatus().ready) {
      return { ok: false, code: "ompk_sidecar_unavailable", models: [], error: "OMPK sidecar is not configured." };
    }
    try {
      const res = payload?.refresh ? await ompkSidecarClient.refreshModels() : await ompkSidecarClient.listModels();
      return { ok: true, models: res.models || [] };
    } catch (err) {
      return { ok: false, code: "ompk_list_failed", models: [], error: err.message };
    }
  });

  targetIpcMain.handle("desktop-action-begin-planning", (event, payload) => {
    const check = validateAssistantSender(event, agentWindowManager);
    if (!check.ok) return { ok: false, code: check.code };
    if (!payload || typeof payload.turnId !== "string") {
      return { ok: false, code: "invalid_payload" };
    }
    return desktopActionController.beginPlanning({
      turnId: payload.turnId,
      webContentsId: check.webContentsId,
    });
  });

  targetIpcMain.handle("desktop-action-propose", async (event, payload) => {
    const check = validateAssistantSender(event, agentWindowManager);
    if (!check.ok) return { ok: false, code: check.code };
    if (!payload || typeof payload.turnId !== "string" || !payload.intent || typeof payload.intent !== "object") {
      return { ok: false, code: "invalid_payload" };
    }
    return desktopActionController.proposeAction({
      turnId: payload.turnId,
      webContentsId: check.webContentsId,
      intent: payload.intent,
    });
  });

  targetIpcMain.handle("desktop-action-request-approval", async (event, payload) => {
    const check = validateAssistantSender(event, agentWindowManager);
    if (!check.ok) return { ok: false, code: check.code };
    if (!payload || typeof payload.turnId !== "string" || typeof payload.actionId !== "string") {
      return { ok: false, code: "invalid_payload" };
    }
    return desktopActionController.requestApproval({
      turnId: payload.turnId,
      actionId: payload.actionId,
      webContentsId: check.webContentsId,
    });
  });

  targetIpcMain.handle("desktop-action-cancel", async (event, payload) => {
    const check = validateAssistantSender(event, agentWindowManager);
    if (!check.ok) return { ok: false, code: check.code };
    return desktopActionController.cancelTurn({
      turnId: typeof payload?.turnId === "string" ? payload.turnId : null,
      webContentsId: check.webContentsId,
      reason: "user_cancelled",
    });
  });

  targetIpcMain.handle("desktop-action-plan-ompk", async (event, payload) => {
    const check = validateAssistantSender(event, agentWindowManager);
    if (!check.ok) return { ok: false, code: check.code };
    if (!payload || typeof payload.turnId !== "string" || typeof payload.utterance !== "string") {
      return { ok: false, code: "invalid_payload" };
    }
    return desktopActionController.runOmpkRestrictedPlan({
      turnId: payload.turnId,
      webContentsId: check.webContentsId,
      utterance: payload.utterance,
      model: typeof payload.model === "string" ? payload.model : undefined,
    });
  });
}

module.exports = {
  registerDesktopActionIpc,
  validateAssistantSender,
  validateAssistantOrSettingsSender,
  isAllowedRendererOrigin,
  queryOmpkPlannerPolicy,
};
