"use strict";

const crypto = require("crypto");
const {
  DESKTOP_ACTION_SCHEMA_VERSION,
  validateDesktopActionIntent,
  getCatalogEntry,
} = require("./desktopActionSchema");

const PLANNING_TIMEOUT_MS = 30_000;
const APPROVAL_TIMEOUT_MS = 60_000;
const EXECUTION_TIMEOUT_MS = 15_000;
const TERMINAL_EXECUTION_TIMEOUT_MS = 50_000;

const TERMINAL_STATES = new Set([
  "verified",
  "denied",
  "cancelled",
  "failed",
  "uncertain",
  "unavailable",
]);

function isManagedUnresolved(policyState) {
  if (!policyState || typeof policyState !== "object") return false;
  if (policyState.managed === true && policyState.resolved === false) return true;
  if (policyState.status === "unresolved" && policyState.managed !== false) return true;
  return false;
}

function defaultPolicyCheck(policyManager, options = {}) {
  if (!policyManager) {
    return { allowed: true, epoch: 0, hasExplicitEpoch: true, reason: null };
  }
  if (typeof policyManager.getDesktopActionPolicy === "function") {
    const res = policyManager.getDesktopActionPolicy(options);
    return {
      ...res,
      hasExplicitEpoch: typeof res?.epoch === "number",
    };
  }
  const state =
    typeof policyManager.getState === "function"
      ? policyManager.getState()
      : typeof policyManager.getEffectivePolicy === "function"
        ? policyManager.getEffectivePolicy()
        : null;
  if (!state) return { allowed: true, epoch: 0, hasExplicitEpoch: true, reason: null };
  const hasExplicitEpoch =
    typeof state.epoch === "number" || Number.isSafeInteger(state.revision);
  const epoch =
    typeof state.epoch === "number"
      ? state.epoch
      : Number.isSafeInteger(state.revision)
        ? state.revision
        : 0;
  if (isManagedUnresolved(state)) {
    return { allowed: false, epoch, hasExplicitEpoch, reason: "managed_policy_unresolved" };
  }
  if (state.agentAllowed === false || state.desktopActionsAllowed === false) {
    return { allowed: false, epoch, hasExplicitEpoch, reason: "policy_blocked" };
  }
  if (
    options?.remoteModel &&
    (state.localOnly === true || state.remoteModelsAllowed === false || state.ompkAllowed === false)
  ) {
    return {
      allowed: false,
      epoch,
      hasExplicitEpoch,
      reason: "policy_remote_model_blocked",
    };
  }
  return { allowed: true, epoch, hasExplicitEpoch, reason: null };
}

class DesktopActionController {
  constructor({
    agentWindowManager = null,
    policyManager = null,
    selectionManager = null,
    client = null,
    dialog = null,
    ompkPlannerRunner = null,
    platform = process.platform,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    onStateChange = null,
  } = {}) {
    this.agentWindowManager = agentWindowManager;
    this.policyManager = policyManager;
    this.selectionManager = selectionManager;
    this.client = client;
    this.dialog = dialog;
    this.ompkPlannerRunner = ompkPlannerRunner;
    this.platform = platform;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onStateChange = onStateChange;

    this._activeTurn = null;
    this._timer = null;
    this._policyEpoch = 0;
    this._policySubscriberEpoch = 0;
    this._unsubscribePolicy = null;

    if (this.policyManager && typeof this.policyManager.subscribe === "function") {
      this._unsubscribePolicy = this.policyManager.subscribe(() => {
        this.handlePolicyChange();
      });
    }
  }

  setPolicyManager(policyManager) {
    if (this._unsubscribePolicy) {
      this._unsubscribePolicy();
      this._unsubscribePolicy = null;
    }
    this.policyManager = policyManager || null;
    if (this.policyManager && typeof this.policyManager.subscribe === "function") {
      this._unsubscribePolicy = this.policyManager.subscribe(() => {
        this.handlePolicyChange();
      });
    }
    if (this._activeTurn && !TERMINAL_STATES.has(this._activeTurn.state)) {
      this.handlePolicyChange();
    } else if (this.policyManager) {
      this._checkPolicy();
    }
  }

  _clearActiveTimer(expectedTurn = undefined) {
    if (expectedTurn !== undefined && this._activeTurn !== expectedTurn) {
      return;
    }
    if (this._timer != null) {
      this.clearTimer(this._timer);
      this._timer = null;
    }
  }

  _scheduleTimeout(turnId, ms, reason = "timeout") {
    this._clearActiveTimer();
    this._timer = this.setTimer(() => {
      const active = this._activeTurn;
      if (!active || active.turnId !== turnId) return;
      void this._invalidateTurn(reason, active);
    }, ms);
  }

  _emitState(expectedTurn = undefined) {
    if (expectedTurn !== undefined && this._activeTurn !== expectedTurn) {
      return;
    }
    const snapshot = this.getPublicState();
    if (typeof this.onStateChange === "function") {
      try {
        this.onStateChange(snapshot);
      } catch {
        // ignore listener errors
      }
    }
    const win = this.agentWindowManager?.window;
    if (win && !win.isDestroyed?.()) {
      try {
        win.webContents?.send?.("desktop-action-state", snapshot);
      } catch {
        // ignore
      }
    }
  }

  _checkPolicy(options) {
    const raw = defaultPolicyCheck(this.policyManager, options);
    const epoch = raw?.hasExplicitEpoch
      ? raw.epoch
      : typeof raw?.epoch === "number" && this._policySubscriberEpoch === 0
        ? raw.epoch
        : this._policySubscriberEpoch;
    this._policyEpoch = epoch;
    return {
      allowed: Boolean(raw?.allowed),
      epoch,
      reason: raw?.allowed ? null : raw?.reason || "policy_blocked",
    };
  }

  getPlannerPolicyStatus({ remoteModel = false, model } = {}) {
    const res = this._checkPolicy(remoteModel ? { remoteModel: true, model } : undefined);
    return {
      allowed: Boolean(res?.allowed),
      reason: res?.allowed ? null : res?.reason || "policy_blocked",
      epoch: typeof res?.epoch === "number" ? res.epoch : 0,
    };
  }

  handlePolicyChange() {
    this._policySubscriberEpoch += 1;
    if (!this._activeTurn || TERMINAL_STATES.has(this._activeTurn.state)) return;
    const t = this._activeTurn;
    const check = this._checkPolicy(
      t.remoteModelPlanning ? { remoteModel: true, model: t.remoteModel } : undefined
    );
    if (!check.allowed || check.epoch !== t.policyEpoch) {
      void this._invalidateTurn("policy_revoked", t);
    }
  }

  getPublicState() {
    const t = this._activeTurn;
    if (!t) {
      return {
        state: "idle",
        turnId: null,
        actionId: null,
        code: null,
        targetAlias: "pk",
        evidenceCode: null,
        boardStatus: null,
        preview: null,
        requiresApproval: false,
      };
    }
    return {
      state: t.state,
      turnId: t.turnId,
      actionId: t.actionId,
      code: t.code,
      targetAlias: "pk",
      evidenceCode: t.evidenceCode,
      boardStatus: t.boardStatus,
      preview: t.preview,
      requiresApproval: t.requiresApproval,
      hasCapturedTarget: Boolean(t.capturedTarget),
    };
  }

  attachCapturedTarget(turnId, target) {
    if (typeof turnId !== "string" || !turnId || !target || typeof target !== "object") {
      return false;
    }
    const t = this._activeTurn;
    if (!t || t.turnId !== turnId) {
      return false;
    }
    if (TERMINAL_STATES.has(t.state) || t.abortController.signal.aborted) {
      return false;
    }
    if (
      t.preparedRecord ||
      t.preparingInFlight ||
      t.state === "prepared" ||
      t.state === "waiting-for-user" ||
      t.state === "executing"
    ) {
      return false;
    }
    if (t.capturedTarget) {
      return false;
    }
    t.capturedTarget = target;
    return true;
  }

  /**
   * Called from agentWindowManager::handleHotkey BEFORE focusing the HUD.
   * Mints an expiring local turn and captures the external target.
   */
  beginTurn({ webContentsId = null, capturedTarget = null } = {}) {
    if (this.platform !== "win32") {
      return { ok: false, code: "unsupported_platform" };
    }
    const policy = this._checkPolicy();
    if (!policy.allowed) {
      return { ok: false, code: policy.reason || "policy_blocked" };
    }

    // Invalidate any prior in-flight turn on pk (one in-flight turn at a time)
    if (this._activeTurn && !TERMINAL_STATES.has(this._activeTurn.state)) {
      void this._invalidateTurn("superseded", this._activeTurn);
    }

    const turnId = crypto.randomUUID();
    const abortController = new AbortController();
    this._activeTurn = {
      turnId,
      actionId: null,
      webContentsId,
      state: "captured",
      code: null,
      evidenceCode: null,
      boardStatus: null,
      preview: null,
      requiresApproval: false,
      capturedTarget: capturedTarget || null,
      policyEpoch: policy.epoch,
      createdAt: this.now(),
      expiresAt: this.now() + PLANNING_TIMEOUT_MS,
      preparedRecord: null,
      preparingInFlight: false,
      preparedOnBridge: false,
      cancelSentToBridge: false,
      pasteInFlight: false,
      dispatched: false,
      dialogOpen: false,
      planningInFlight: false,
      remoteModelPlanning: false,
      remoteModel: undefined,
      abortController,
    };

    this._scheduleTimeout(turnId, PLANNING_TIMEOUT_MS, "timeout");
    this._emitState();
    return { ok: true, turnId, state: this.getPublicState() };
  }

  /**
   * Marks the turn as planning (before sending speech to a planner provider).
   * Re-checks organization policy.
   */
  beginPlanning({ turnId, webContentsId }) {
    const t = this._activeTurn;
    if (!t || t.turnId !== turnId) {
      return { ok: false, code: "invalid_turn" };
    }
    if (t.webContentsId != null && webContentsId != null && t.webContentsId !== webContentsId) {
      return { ok: false, code: "caller_mismatch" };
    }
    if (t.state !== "captured" || t.abortController.signal.aborted) {
      return { ok: false, code: "invalid_state", state: this.getPublicState() };
    }
    if (this.now() > t.expiresAt) {
      void this._invalidateTurn("timeout", t);
      return { ok: false, code: "turn_expired", state: this.getPublicState() };
    }
    const policy = this._checkPolicy();
    if (!policy.allowed || policy.epoch !== t.policyEpoch) {
      void this._invalidateTurn("policy_revoked", t);
      return { ok: false, code: policy.reason || "policy_revoked" };
    }
    t.state = "planning";
    this._emitState(t);
    return { ok: true, turnId: t.turnId, state: this.getPublicState() };
  }

  /**
   * Receives a planner proposal from the authorized assistant renderer.
   * Validates strictly, prepares via pk-suite, and either executes immediately
   * (for read-only actions) or enters `waiting-for-user` (for approval-gated actions).
   */
  async proposeAction({ turnId, webContentsId, intent }) {
    const t = this._activeTurn;
    if (!t || t.turnId !== turnId) {
      return { ok: false, code: "invalid_turn" };
    }
    if (t.webContentsId != null && webContentsId != null && t.webContentsId !== webContentsId) {
      return { ok: false, code: "caller_mismatch" };
    }
    // Duplicate proposals yield existing state, never a second action
    if (t.preparedRecord || t.preparingInFlight) {
      return { ok: true, duplicate: true, state: this.getPublicState() };
    }
    if (
      (t.state !== "captured" && t.state !== "planning") ||
      t.abortController.signal.aborted
    ) {
      return { ok: false, code: "invalid_state", state: this.getPublicState() };
    }
    if (this.now() > t.expiresAt) {
      await this._invalidateTurn("timeout", t);
      return { ok: false, code: "turn_expired", state: this.getPublicState() };
    }

    const policy = this._checkPolicy();
    if (!policy.allowed || policy.epoch !== t.policyEpoch) {
      await this._invalidateTurn("policy_revoked", t);
      return { ok: false, code: policy.reason || "policy_revoked", state: this.getPublicState() };
    }

    const validated = validateDesktopActionIntent(intent);
    if (!validated.ok) {
      return { ok: false, code: "invalid_intent", error: validated.error };
    }
    const canonicalIntent = validated.intent;
    const catalogEntry = getCatalogEntry(canonicalIntent);
    if (!catalogEntry) {
      return { ok: false, code: "unsupported" };
    }

    // Strict paste requires a captured Windows Notepad target from hotkey press
    if (canonicalIntent.kind === "paste_here" && !t.capturedTarget) {
      t.state = "unavailable";
      t.code = "no_captured_target";
      this._clearActiveTimer(t);
      this._emitState(t);
      return { ok: false, code: "no_captured_target", state: this.getPublicState() };
    }

    const actionId = crypto.randomUUID();
    t.actionId = actionId;
    t.preparingInFlight = true;

    let prepareResp;
    try {
      prepareResp = await this.client.callEnvelope(
        {
          v: DESKTOP_ACTION_SCHEMA_VERSION,
          turnId: t.turnId,
          actionId,
          phase: "prepare",
          intent: canonicalIntent,
        },
        { timeoutMs: 10_000, signal: t.abortController.signal }
      );
      t.preparedOnBridge = true;
    } catch (err) {
      if (
        this._activeTurn !== t ||
        TERMINAL_STATES.has(t.state) ||
        t.abortController.signal.aborted
      ) {
        return { ok: false, code: t.code || "cancelled", state: this.getPublicState() };
      }
      t.state = "failed";
      t.code = "bridge_prepare_failed";
      this._clearActiveTimer(t);
      this._emitState(t);
      return { ok: false, code: t.code, error: err?.message, state: this.getPublicState() };
    } finally {
      t.preparingInFlight = false;
    }

    if (
      this._activeTurn !== t ||
      (t.state !== "captured" && t.state !== "planning") ||
      TERMINAL_STATES.has(t.state) ||
      t.abortController.signal.aborted
    ) {
      if (t.preparedOnBridge && !t.cancelSentToBridge && this.client) {
        t.cancelSentToBridge = true;
        try {
          const cancelResp = await this.client.callEnvelope(
            {
              v: DESKTOP_ACTION_SCHEMA_VERSION,
              turnId: t.turnId,
              actionId,
              phase: "cancel",
              reason: t.code || "user_cancelled",
            },
            { timeoutMs: 5000 }
          );
          if (!t.boardStatus) {
            t.boardStatus = cancelResp?.boardStatus || null;
          }
        } catch {
          if (!t.boardStatus) {
            t.boardStatus = "not_logged";
          }
        }
      }
      return { ok: false, code: t.code || "cancelled", state: this.getPublicState() };
    }
    if (this.now() > t.expiresAt) {
      await this._invalidateTurn("timeout", t);
      return { ok: false, code: "turn_expired", state: this.getPublicState() };
    }
    const postPolicy = this._checkPolicy();
    if (!postPolicy.allowed || postPolicy.epoch !== t.policyEpoch) {
      await this._invalidateTurn("policy_revoked", t);
      return {
        ok: false,
        code: postPolicy.reason || "policy_revoked",
        state: this.getPublicState(),
      };
    }

    const requiresApproval = Boolean(catalogEntry.requiresApproval);
    const preview = this._buildAuthoritativePreview(canonicalIntent, catalogEntry, t.capturedTarget, prepareResp?.preview);

    // Immutable in-memory prepared record
    t.preparedRecord = Object.freeze({
      v: DESKTOP_ACTION_SCHEMA_VERSION,
      turnId: t.turnId,
      actionId,
      webContentsId: t.webContentsId,
      operation: canonicalIntent.kind,
      catalogAction: catalogEntry.catalogAction,
      intent: Object.freeze({ ...canonicalIntent }),
      capturedTarget: t.capturedTarget ? Object.freeze({ ...t.capturedTarget }) : null,
      policyEpoch: t.policyEpoch,
      requiresApproval,
      expiresAt: this.now() + (requiresApproval ? APPROVAL_TIMEOUT_MS : EXECUTION_TIMEOUT_MS),
    });
    t.consumed = false;
    t.requiresApproval = requiresApproval;
    t.preview = preview;
    t.state = requiresApproval ? "waiting-for-user" : "prepared";

    if (requiresApproval) {
      this._scheduleTimeout(t.turnId, APPROVAL_TIMEOUT_MS, "timeout");
      this._emitState(t);
      return { ok: true, state: this.getPublicState() };
    }

    // Read-only action: execute immediately without modal approval
    this._emitState(t);
    return this._executePrepared(t);
  }

  _buildAuthoritativePreview(intent, catalogEntry, capturedTarget, bridgePreview) {
    if (intent.kind === "paste_here") {
      return {
        kind: "paste_here",
        title: "Paste into Notepad",
        targetAlias: "pk",
        targetApp: capturedTarget?.appName || "Notepad",
        targetDocument: capturedTarget?.documentTitle || "Untitled",
        text: intent.text,
      };
    }
    if (intent.kind === "terminal_recipe") {
      return {
        kind: "terminal_recipe",
        title: "Run project status check",
        targetAlias: "pk",
        command: catalogEntry.command,
        cwd: catalogEntry.cwd,
      };
    }
    return bridgePreview || {
      kind: intent.kind,
      title: catalogEntry.label,
      targetAlias: "pk",
    };
  }

  /**
   * Renderer requests the OS-native main-owned confirmation dialog.
   * Renderer can NEVER assert approved:true; only the native dialog result decides.
   */
  async requestApproval({ turnId, actionId, webContentsId }) {
    const t = this._activeTurn;
    if (!t || t.turnId !== turnId || t.actionId !== actionId) {
      return { ok: false, code: "invalid_action" };
    }
    if (t.webContentsId != null && webContentsId != null && t.webContentsId !== webContentsId) {
      return { ok: false, code: "caller_mismatch" };
    }
    if (t.state !== "waiting-for-user" || !t.preparedRecord || t.consumed) {
      return { ok: true, duplicate: true, state: this.getPublicState() };
    }
    if (t.dialogOpen) {
      return { ok: true, duplicate: true, state: this.getPublicState() };
    }
    if (this.now() > t.preparedRecord.expiresAt) {
      await this._invalidateTurn("timeout", t);
      return { ok: false, code: "approval_expired", state: this.getPublicState() };
    }
    const prePolicy = this._checkPolicy();
    if (!prePolicy.allowed || prePolicy.epoch !== t.preparedRecord.policyEpoch) {
      await this._invalidateTurn("policy_revoked", t);
      return {
        ok: false,
        code: prePolicy.reason || "policy_revoked",
        state: this.getPublicState(),
      };
    }
    if (!this.dialog || typeof this.dialog.showMessageBox !== "function") {
      return { ok: false, code: "dialog_unavailable" };
    }

    t.dialogOpen = true;
    const parentWin =
      this.agentWindowManager?.window && !this.agentWindowManager.window.isDestroyed?.()
        ? this.agentWindowManager.window
        : undefined;

    const preview = t.preview || {};
    let detail = "";
    if (preview.kind === "paste_here") {
      detail = `Target: ${preview.targetApp} (${preview.targetDocument}) on pk\n\nExact text to insert:\n${preview.text}`;
    } else if (preview.kind === "terminal_recipe") {
      detail = `Target: pk\nCommand: ${preview.command}\nDirectory: ${preview.cwd}`;
    } else {
      detail = `Target: pk`;
    }

    let response;
    try {
      const boxOpts = {
        type: "question",
        title: "Confirm Desktop Action",
        message: preview.title || "Approve this desktop action?",
        detail,
        buttons: ["Approve", "Cancel"],
        defaultId: 1, // Default to Cancel
        cancelId: 1,
        noLink: true,
      };
      response = parentWin
        ? await this.dialog.showMessageBox(parentWin, boxOpts)
        : await this.dialog.showMessageBox(boxOpts);
    } finally {
      t.dialogOpen = false;
    }

    // Re-check validity after dialog returns (could have been cancelled/expired/policy-revoked while open)
    if (
      this._activeTurn !== t ||
      t.state !== "waiting-for-user" ||
      t.consumed ||
      t.abortController.signal.aborted
    ) {
      return { ok: false, code: "stale_decision", state: this.getPublicState() };
    }
    if (this.now() > t.preparedRecord.expiresAt) {
      await this._invalidateTurn("timeout", t);
      return { ok: false, code: "stale_decision", state: this.getPublicState() };
    }
    const postPolicy = this._checkPolicy();
    if (!postPolicy.allowed || postPolicy.epoch !== t.preparedRecord.policyEpoch) {
      await this._invalidateTurn("policy_revoked", t);
      return {
        ok: false,
        code: postPolicy.reason || "policy_revoked",
        state: this.getPublicState(),
      };
    }

    const approved = response && response.response === 0;
    if (!approved) {
      return this._denyPrepared(t);
    }

    return this._executePrepared(t);
  }

  async _denyPrepared(t) {
    if (
      this._activeTurn !== t ||
      TERMINAL_STATES.has(t.state) ||
      t.abortController.signal.aborted
    ) {
      return { ok: false, code: t.code || "cancelled", state: this.getPublicState() };
    }
    if (t.consumed) return { ok: true, duplicate: true, state: this.getPublicState() };
    t.consumed = true;
    this._clearActiveTimer(t);
    t.state = "denied";
    t.code = "user_denied";
    t.evidenceCode = "user_denied";
    try {
      const resp = await this.client.callEnvelope(
        {
          v: DESKTOP_ACTION_SCHEMA_VERSION,
          turnId: t.turnId,
          actionId: t.actionId,
          phase: "finish",
          outcome: "denied",
          evidenceCode: "user_denied",
        },
        { timeoutMs: 8000 }
      );
      t.boardStatus = resp?.boardStatus || null;
    } catch {
      t.boardStatus = "not_logged";
    }
    if (this._activeTurn !== t) {
      return { ok: true, state: this.getPublicState() };
    }
    this._emitState(t);
    return { ok: true, state: this.getPublicState() };
  }

  async _executePrepared(t) {
    if (
      this._activeTurn !== t ||
      TERMINAL_STATES.has(t.state) ||
      t.abortController.signal.aborted
    ) {
      return { ok: false, code: t.code || "cancelled", state: this.getPublicState() };
    }
    // Atomic single-use consumption before first side effect
    if (t.consumed || !t.preparedRecord) {
      return { ok: true, duplicate: true, state: this.getPublicState() };
    }
    if (this.now() > t.preparedRecord.expiresAt) {
      await this._invalidateTurn("timeout", t);
      return { ok: false, code: "turn_expired", state: this.getPublicState() };
    }
    const policy = this._checkPolicy();
    if (!policy.allowed || policy.epoch !== t.preparedRecord.policyEpoch) {
      await this._invalidateTurn("policy_revoked", t);
      return { ok: false, code: policy.reason || "policy_revoked", state: this.getPublicState() };
    }

    t.consumed = true;
    t.dispatched = t.preparedRecord.operation !== "paste_here";
    t.state = "executing";
    const timeoutMs =
      t.preparedRecord.operation === "terminal_recipe"
        ? TERMINAL_EXECUTION_TIMEOUT_MS
        : EXECUTION_TIMEOUT_MS;
    this._scheduleTimeout(t.turnId, timeoutMs, "timeout");
    this._emitState(t);

    let execResp;
    try {
      execResp = await this.client.callEnvelope(
        {
          v: DESKTOP_ACTION_SCHEMA_VERSION,
          turnId: t.turnId,
          actionId: t.actionId,
          phase: "execute",
        },
        { timeoutMs, signal: t.abortController.signal }
      );
    } catch (err) {
      if (
        this._activeTurn !== t ||
        TERMINAL_STATES.has(t.state) ||
        t.abortController.signal.aborted
      ) {
        return { ok: false, code: t.code || "cancelled", state: this.getPublicState() };
      }
      // Transport loss after dispatch -> uncertain, never retry
      t.state = "uncertain";
      t.code = "transport_lost_after_dispatch";
      t.evidenceCode = "transport_lost";
      this._clearActiveTimer(t);
      this._emitState(t);
      return { ok: false, code: t.code, error: err?.message, state: this.getPublicState() };
    }

    if (
      this._activeTurn !== t ||
      TERMINAL_STATES.has(t.state) ||
      t.abortController.signal.aborted
    ) {
      return { ok: false, code: t.code || "cancelled", state: this.getPublicState() };
    }

    // Paste stays in Electron main where the Windows target was captured
    if (
      t.preparedRecord.operation === "paste_here" &&
      execResp?.state === "authorized_local_callback"
    ) {
      return this._executeLocalStrictPaste(t);
    }

    this._clearActiveTimer(t);
    t.state = TERMINAL_STATES.has(execResp?.state) ? execResp.state : "uncertain";
    t.code = execResp?.code || t.state;
    t.evidenceCode = execResp?.evidenceCode || null;
    t.boardStatus = execResp?.boardStatus || null;
    this._emitState(t);
    return { ok: t.state === "verified", state: this.getPublicState() };
  }

  async _executeLocalStrictPaste(t) {
    if (
      this._activeTurn !== t ||
      t.state !== "executing" ||
      TERMINAL_STATES.has(t.state) ||
      t.abortController.signal.aborted
    ) {
      return { ok: false, code: t.code || "cancelled", state: this.getPublicState() };
    }
    const policy = this._checkPolicy();
    if (!policy.allowed || policy.epoch !== t.preparedRecord.policyEpoch) {
      await this._invalidateTurn("policy_revoked", t);
      return {
        ok: false,
        code: policy.reason || "policy_revoked",
        state: this.getPublicState(),
      };
    }

    let outcome = "failed";
    let evidenceCode = "paste_helper_unavailable";
    if (
      this.selectionManager &&
      typeof this.selectionManager.pasteStrictDesktopTarget === "function"
    ) {
      t.pasteInFlight = true;
      try {
        const res = await this.selectionManager.pasteStrictDesktopTarget(
          t.preparedRecord.capturedTarget,
          t.preparedRecord.intent.text,
          { signal: t.abortController.signal }
        );
        const wasDispatched =
          typeof res?.dispatched === "boolean" ? res.dispatched : res?.status !== "failed";
        t.dispatched = wasDispatched;
        const aborted = t.abortController.signal.aborted;
        if (!wasDispatched) {
          outcome = "failed";
          evidenceCode =
            res?.evidenceCode ||
            res?.code ||
            (aborted ? "cancelled_before_dispatch" : "target_changed");
        } else if (res?.status === "verified" && !aborted) {
          outcome = "verified";
          evidenceCode = res.evidenceCode || "notepad_paste_verified";
        } else {
          outcome = "uncertain";
          if (res?.status === "verified") {
            evidenceCode = "cancelled_after_dispatch";
          } else {
            evidenceCode =
              res?.evidenceCode && res.evidenceCode !== "notepad_paste_verified"
                ? res.evidenceCode
                : "notepad_paste_postcondition_unverified";
          }
        }
      } catch {
        outcome = "uncertain";
        evidenceCode = "paste_exception";
      } finally {
        t.pasteInFlight = false;
      }
    }

    if (TERMINAL_STATES.has(t.state)) {
      // Already finalized and emitted (e.g. execution timeout while paste hung).
      // Never overwrite t.state or emit a second terminal state; close out bridge record best-effort.
      try {
        const finishResp = await this.client.callEnvelope(
          {
            v: DESKTOP_ACTION_SCHEMA_VERSION,
            turnId: t.turnId,
            actionId: t.actionId,
            phase: "finish",
            outcome: t.state,
            evidenceCode: t.evidenceCode || t.code || "execution_timeout",
          },
          { timeoutMs: 8000 }
        );
        if (!t.boardStatus) {
          t.boardStatus = finishResp?.boardStatus || "not_logged";
        }
      } catch {
        if (!t.boardStatus) {
          t.boardStatus = "log_unknown";
        }
      }
      return { ok: false, code: t.code || "cancelled", state: this.getPublicState() };
    }

    this._clearActiveTimer(t);
    t.state = outcome;
    t.code = evidenceCode;
    t.evidenceCode = evidenceCode;

    let boardStatus = "not_logged";
    try {
      const finishResp = await this.client.callEnvelope(
        {
          v: DESKTOP_ACTION_SCHEMA_VERSION,
          turnId: t.turnId,
          actionId: t.actionId,
          phase: "finish",
          outcome,
          evidenceCode,
        },
        { timeoutMs: 8000 }
      );
      boardStatus = finishResp?.boardStatus || "not_logged";
    } catch {
      boardStatus = "log_unknown";
    }
    t.boardStatus = boardStatus;

    if (this._activeTurn !== t) {
      return { ok: false, code: "superseded", state: this.getPublicState() };
    }

    this._emitState(t);
    return { ok: outcome === "verified", state: this.getPublicState() };
  }

  async cancelTurn({ turnId = null, webContentsId = null, reason = "user_cancelled" } = {}) {
    const t = this._activeTurn;
    if (!t || TERMINAL_STATES.has(t.state)) {
      return { ok: true, state: this.getPublicState() };
    }
    if (turnId && t.turnId !== turnId) {
      return { ok: false, code: "invalid_turn" };
    }
    if (t.webContentsId != null && webContentsId != null && t.webContentsId !== webContentsId) {
      return { ok: false, code: "caller_mismatch" };
    }
    await this._invalidateTurn(reason, t);
    return { ok: true, state: this.getPublicState() };
  }

  async _invalidateTurn(reason, expectedTurn = this._activeTurn) {
    const t = expectedTurn;
    if (!t || this._activeTurn !== t || TERMINAL_STATES.has(t.state)) return;

    if (t.pasteInFlight && !t.dispatched && reason !== "timeout") {
      if (reason === "superseded") {
        this._clearActiveTimer(t);
      }
      t.abortController.abort(reason);
      return;
    }

    this._clearActiveTimer(t);
    t.abortController.abort(reason);

    if (t.dispatched || (t.pasteInFlight && reason === "timeout")) {
      // After dispatch (or if pasteInFlight exceeded the execution timeout):
      // stop further work and report uncertain, not rollback
      t.state = "uncertain";
      t.code = reason === "timeout" ? "execution_timeout" : "cancelled_after_dispatch";
      t.evidenceCode = t.code;
      this._emitState(t);
      return;
    }

    const hadPrepared = Boolean((t.preparedRecord || t.preparedOnBridge) && t.actionId);
    t.consumed = true;
    t.state = "cancelled";
    t.code = reason;
    t.evidenceCode = reason;

    if (hadPrepared && !t.cancelSentToBridge && this.client) {
      t.cancelSentToBridge = true;
      try {
        const resp = await this.client.callEnvelope(
          {
            v: DESKTOP_ACTION_SCHEMA_VERSION,
            turnId: t.turnId,
            actionId: t.actionId,
            phase: "cancel",
            reason,
          },
          { timeoutMs: 5000 }
        );
        t.boardStatus = resp?.boardStatus || null;
      } catch {
        t.boardStatus = "not_logged";
      }
    }
    if (this._activeTurn !== t) return;
    this._emitState(t);
  }

  handleWindowHiddenOrClosed() {
    if (this._activeTurn && !TERMINAL_STATES.has(this._activeTurn.state)) {
      void this._invalidateTurn("window_closed", this._activeTurn);
    }
  }

  handleWindowBlur() {
    // HUD/native dialog focus is expected; only invalidate if awaiting approval and dialog is NOT open
    const t = this._activeTurn;
    if (t && t.state === "waiting-for-user" && !t.dialogOpen) {
      void this._invalidateTurn("focus_lost", t);
    }
  }

  async runOmpkRestrictedPlan({ turnId, webContentsId, utterance, model }) {
    const t = this._activeTurn;
    if (!t || t.turnId !== turnId) {
      return { ok: false, code: "invalid_turn" };
    }
    if (t.webContentsId != null && webContentsId != null && t.webContentsId !== webContentsId) {
      return { ok: false, code: "caller_mismatch" };
    }
    if (t.state !== "planning") {
      return { ok: false, code: "invalid_state", state: this.getPublicState() };
    }
    if (t.planningInFlight) {
      return { ok: false, code: "planning_in_progress", state: this.getPublicState() };
    }
    if (this.now() > t.expiresAt) {
      await this._invalidateTurn("timeout", t);
      return { ok: false, code: "turn_expired", state: this.getPublicState() };
    }
    if (!this.ompkPlannerRunner) {
      return {
        ok: false,
        code: "ompk_planner_unavailable",
        error: "Restricted OMPK planner unavailable",
      };
    }
    const policy = this._checkPolicy({ remoteModel: true, model });
    if (!policy.allowed || policy.epoch !== t.policyEpoch) {
      await this._invalidateTurn("policy_revoked", t);
      return { ok: false, code: policy.reason || "policy_revoked", state: this.getPublicState() };
    }

    t.planningInFlight = true;
    t.remoteModelPlanning = true;
    t.remoteModel = model;
    let planResult;
    try {
      planResult = await this.ompkPlannerRunner({
        utterance,
        model,
        signal: t.abortController.signal,
      });
    } catch (err) {
      if (this._activeTurn !== t || t.state !== "planning" || t.abortController.signal.aborted) {
        return { ok: false, code: t.code || "cancelled", state: this.getPublicState() };
      }
      if (this.now() > t.expiresAt) {
        await this._invalidateTurn("timeout", t);
        return { ok: false, code: "turn_expired", state: this.getPublicState() };
      }
      const errPolicy = this._checkPolicy({ remoteModel: true, model });
      if (!errPolicy.allowed || errPolicy.epoch !== t.policyEpoch) {
        await this._invalidateTurn("policy_revoked", t);
        return {
          ok: false,
          code: errPolicy.reason || "policy_revoked",
          state: this.getPublicState(),
        };
      }
      return {
        ok: false,
        code: "ompk_plan_failed",
        error: err?.message || "Restricted OMPK planner failed",
        state: this.getPublicState(),
      };
    } finally {
      t.planningInFlight = false;
      t.remoteModelPlanning = false;
      t.remoteModel = undefined;
    }

    if (this._activeTurn !== t || t.state !== "planning" || t.abortController.signal.aborted) {
      return { ok: false, code: t.code || "cancelled", state: this.getPublicState() };
    }
    if (this.now() > t.expiresAt) {
      await this._invalidateTurn("timeout", t);
      return { ok: false, code: "turn_expired", state: this.getPublicState() };
    }
    const postPolicy = this._checkPolicy({ remoteModel: true, model });
    if (!postPolicy.allowed || postPolicy.epoch !== t.policyEpoch) {
      await this._invalidateTurn("policy_revoked", t);
      return {
        ok: false,
        code: postPolicy.reason || "policy_revoked",
        state: this.getPublicState(),
      };
    }

    return planResult;
  }

  async dispose() {
    this._clearActiveTimer();
    if (this._unsubscribePolicy) {
      this._unsubscribePolicy();
      this._unsubscribePolicy = null;
    }
    if (this._activeTurn && !TERMINAL_STATES.has(this._activeTurn.state)) {
      await this._invalidateTurn("window_closed", this._activeTurn);
    }
    if (this.client && typeof this.client.dispose === "function") {
      await this.client.dispose();
    }
  }
}

module.exports = {
  DesktopActionController,
  PLANNING_TIMEOUT_MS,
  APPROVAL_TIMEOUT_MS,
  EXECUTION_TIMEOUT_MS,
  TERMINAL_EXECUTION_TIMEOUT_MS,
};
