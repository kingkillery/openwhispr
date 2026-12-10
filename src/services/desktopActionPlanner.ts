import {
  DESKTOP_ACTION_TOOL_NAME,
  PLANNER_TOOL_PARAMETERS_JSON_SCHEMA,
  SHARED_PLANNER_INSTRUCTION,
  validateDesktopActionIntent,
} from "../helpers/desktopActionSchema.mjs";
import { resolveDictationAgentInference } from "../helpers/dictationAgentInference.js";
import { ensureV1Suffix, isGeminiOpenAIBase } from "../config/constants";
import { resolveRetiredCloudModel } from "../config/retiredCloudModelPolicy.js";
import { isEnterpriseProvider } from "../models/ModelRegistry";
import { getRetiredModel, registryData as modelRegistryData } from "../models/registryData.js";
import {
  getManagedScopeResolution,
  refreshEnterpriseIdentityForUse,
} from "../stores/enterpriseIdentityStore";
import {
  isAgentAllowed,
  isLlmSelectionAllowed,
  type PolicyDecisionSnapshot,
} from "../stores/policyRules";
import { usePolicyStore } from "../stores/policyStore";
import {
  getSettings,
  selectIsCloudDictationAgentMode,
  type SettingsState,
} from "../stores/settingsStore";
import type { InferenceMode } from "../types/electron";
import type {
  EnterpriseSetupMode,
  ManagedEnterpriseScopeResolution,
} from "../types/enterpriseIdentity";
import { adjustBedrockModelForRegion } from "../utils/bedrockRegions";
import { isSecureHttpEndpoint, matchesHost } from "../utils/urlUtils";
import { cancelRequest, trackRequest } from "./ai/requestCancellation";
import type { ReasoningConfig } from "./BaseReasoningService";

export type LocalDesktopActionPlanner = "openwhispr-config" | "ompk-restricted";

export interface DesktopActionPublicState {
  state:
    | "idle"
    | "captured"
    | "planning"
    | "prepared"
    | "waiting-for-user"
    | "executing"
    | "verified"
    | "denied"
    | "cancelled"
    | "failed"
    | "uncertain"
    | "unavailable";
  turnId: string | null;
  actionId: string | null;
  code: string | null;
  targetAlias: string;
  evidenceCode: string | null;
  boardStatus: "logged" | "not_logged" | "log_unknown" | "skipped" | null;
  preview: Record<string, unknown> | null;
  requiresApproval: boolean;
  hasCapturedTarget?: boolean;
}

export function getSharedDesktopPlannerPrompt(): string {
  return [
    SHARED_PLANNER_INSTRUCTION,
    "",
    "Supported catalog on `pk` (use tool `pk_desktop_action` with one of these exact shapes):",
    '- Open Agent Board: {"kind":"open_page","page":"agent_board"}',
    '- Check desktop status: {"kind":"device_status","device":"pk"}',
    '- Paste plain text into captured Notepad: {"kind":"paste_here","text":"<exact text>"}',
    '- Run project status check: {"kind":"terminal_recipe","recipe":"openwhispr_git_status"}',
  ].join("\n");
}

/**
 * Mirrors pk-suite `src/desktop-actions/board.ts::formatShortActionId` exactly so
 * the HUD suffix matches the short ID in the sanitized Agent Board message.
 */
export function formatShortActionId(actionId: string): string {
  const cleaned = actionId.replace(/[^A-Za-z0-9_-]/g, "");
  return (cleaned.slice(-10) || "unknown").slice(0, 10);
}

/**
 * Deterministic HUD wording rendered strictly from the trusted executor receipt.
 * Never delegates outcome wording to a model.
 */
export function formatDesktopActionOutcome(state: DesktopActionPublicState): string {
  const shortId = state.actionId ? formatShortActionId(state.actionId) : "";
  const idSuffix = shortId ? ` (${shortId})` : "";
  const boardSuffix =
    state.boardStatus === "not_logged"
      ? " [Activity not logged to Agent Board]"
      : state.boardStatus === "log_unknown"
        ? " [Agent Board logging status unknown]"
        : "";

  switch (state.state) {
    case "verified":
      return `Completed on ${state.targetAlias}: ${state.evidenceCode || state.code || "verified"}${idSuffix}.${boardSuffix}`;
    case "denied":
      return `Action denied${idSuffix}.${boardSuffix}`;
    case "cancelled":
      return `Action cancelled (${state.code || "cancelled"})${idSuffix}.${boardSuffix}`;
    case "uncertain":
      return `Action outcome uncertain (${state.evidenceCode || state.code || "uncertain"})${idSuffix}.${boardSuffix}`;
    case "unavailable":
      return `Action unavailable (${state.code || "unavailable"})${idSuffix}.${boardSuffix}`;
    case "failed":
      return `Action failed (${state.evidenceCode || state.code || "failed"})${idSuffix}.${boardSuffix}`;
    case "waiting-for-user":
      return `Waiting for confirmation on ${state.targetAlias}${idSuffix}.`;
    case "executing":
      return `Running on ${state.targetAlias}${idSuffix}...`;
    default:
      return "";
  }
}

export function validateSingleProposalBuffer(proposals: unknown[]): {
  ok: boolean;
  intent?: Record<string, unknown>;
  error?: string;
} {
  if (proposals.length === 0) {
    return { ok: true, intent: undefined };
  }
  if (proposals.length > 1) {
    return {
      ok: false,
      error: "Only one desktop action may be proposed per voice turn.",
    };
  }
  const checked = validateDesktopActionIntent(proposals[0]);
  if (!checked.ok) {
    return { ok: false, error: checked.error };
  }
  return { ok: true, intent: checked.intent as Record<string, unknown> };
}

export { DESKTOP_ACTION_TOOL_NAME, SHARED_PLANNER_INSTRUCTION };

export type ConfiguredDesktopActionErrorCode =
  | "configured_model_unavailable"
  | "invalid_planner_response"
  | "planner_cancelled"
  | "planner_failed";

export type ConfiguredDesktopActionPlanResult =
  | { ok: true; proposal: Record<string, unknown> }
  | { ok: true; proposal: null; message: string }
  | { ok: false; code: string; error: string };

export interface ConfiguredPlannerIdentity {
  mode: string;
  provider: string;
  model: string;
  endpoint: string;
}

export interface ConfiguredModelStatus {
  available: boolean;
  retired?: boolean;
  reason?: string;
}

export interface ConfiguredDesktopPlannerDeps {
  getSettings: () => Partial<SettingsState>;
  getPolicyState: () => PolicyDecisionSnapshot & { localOnly?: boolean; requireSignIn?: boolean };
  getManagedResolution: (setupMode: EnterpriseSetupMode) => ManagedEnterpriseScopeResolution;
  refreshManagedIdentity: () => Promise<void> | undefined;
  subscribePolicy: (listener: () => void) => () => void;
  resolveInference: typeof resolveDictationAgentInference;
  getModelStatus: (
    provider: string,
    mode: InferenceMode,
    model: string
  ) => Promise<ConfiguredModelStatus> | ConfiguredModelStatus;
  processText: (
    text: string,
    model: string,
    agentName: string | null,
    config: ReasoningConfig
  ) => Promise<string>;
  trackRequest: (requestId: string) => () => void;
  cancelRequest: (requestId: string) => void;
  cancelLocalReasoning: (requestId: string) => unknown;
  createRequestId: () => string;
}

export const CONFIGURED_PLANNER_JSON_INSTRUCTION =
  'Return exactly one JSON object: {"proposal":<one catalog intent>} or {"message":<one short clarification or unsupported notice>}.';

export const CONFIGURED_PLANNER_RESPONSE_SCHEMA: Record<string, unknown> = Object.freeze({
  type: "object",
  oneOf: [
    {
      type: "object",
      properties: {
        proposal: PLANNER_TOOL_PARAMETERS_JSON_SCHEMA,
      },
      required: ["proposal"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        message: { type: "string", minLength: 1 },
      },
      required: ["message"],
      additionalProperties: false,
    },
  ],
});

export function getConfiguredDesktopPlannerPrompt(): string {
  const catalogLines = getSharedDesktopPlannerPrompt().split("\n").slice(3);
  return [
    SHARED_PLANNER_INSTRUCTION,
    "",
    "Supported catalog on `pk`:",
    ...catalogLines,
    "",
    CONFIGURED_PLANNER_JSON_INSTRUCTION,
  ].join("\n");
}

const DISALLOWED_CUSTOM_HOSTS = [
  "api.groq.com",
  "api.anthropic.com",
  "generativelanguage.googleapis.com",
  "tinfoil.sh",
] as const;

function isValidCustomEndpoint(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  const normalized = ensureV1Suffix(trimmed);
  if (!normalized) return false;
  if (
    !isGeminiOpenAIBase(normalized) &&
    (DISALLOWED_CUSTOM_HOSTS.some((host) => normalized.includes(host)) ||
      matchesHost(normalized, "generativelanguage.googleapis.com"))
  ) {
    return false;
  }
  return isSecureHttpEndpoint(normalized);
}

export function isConfiguredModelRetired(
  mode: InferenceMode,
  provider: string,
  model: string
): boolean {
  const trimmed = model.trim();
  if (!trimmed) return false;
  if (mode === "local") {
    return modelRegistryData.localProviders.some((p) =>
      Boolean(getRetiredModel("localProviders", p.id, trimmed))
    );
  }
  if (mode === "enterprise") {
    const catalogId =
      provider === "bedrock" ? adjustBedrockModelForRegion(trimmed, "us-east-1") : trimmed;
    if (getRetiredModel("enterpriseProviders", provider, catalogId)) return true;
    return resolveRetiredCloudModel(provider, catalogId) !== catalogId;
  }
  if (mode === "providers" || mode === "openwhispr") {
    if (getRetiredModel("cloudProviders", provider, trimmed)) return true;
    return resolveRetiredCloudModel(provider, trimmed) !== trimmed;
  }
  return false;
}

async function defaultGetModelStatus(
  provider: string,
  mode: InferenceMode,
  model: string
): Promise<ConfiguredModelStatus> {
  if (isConfiguredModelRetired(mode, provider, model)) {
    return { available: false, retired: true };
  }
  if (
    mode === "local" &&
    model &&
    typeof window !== "undefined" &&
    typeof window.electronAPI?.modelGetAll === "function"
  ) {
    try {
      const models = await window.electronAPI.modelGetAll();
      if (!Array.isArray(models)) {
        return { available: false };
      }
      const entry = models.find((item) => item?.id === model);
      if (!entry || entry.isDownloaded === false) {
        return { available: false };
      }
    } catch {
      return { available: false };
    }
  }
  return { available: true, retired: false };
}

async function defaultProcessText(
  text: string,
  model: string,
  agentName: string | null,
  config: ReasoningConfig
): Promise<string> {
  const { default: ReasoningService } = await import("./ReasoningService");
  return ReasoningService.processText(text, model, agentName, config);
}

const DEFAULT_CONFIGURED_PLANNER_DEPS: ConfiguredDesktopPlannerDeps = {
  getSettings: () => getSettings(),
  getPolicyState: () => usePolicyStore.getState(),
  getManagedResolution: (setupMode: EnterpriseSetupMode) =>
    getManagedScopeResolution("dictationAgent", setupMode),
  refreshManagedIdentity: () => refreshEnterpriseIdentityForUse(),
  subscribePolicy: (listener: () => void) => usePolicyStore.subscribe(listener),
  resolveInference: resolveDictationAgentInference,
  getModelStatus: defaultGetModelStatus,
  processText: defaultProcessText,
  trackRequest,
  cancelRequest,
  cancelLocalReasoning: (requestId: string) =>
    typeof window !== "undefined"
      ? window.electronAPI?.cancelLocalReasoning?.(requestId)
      : undefined,
  createRequestId: () => crypto.randomUUID(),
};

interface ResolvedConfiguredPlannerTarget {
  mode: InferenceMode;
  provider: string;
  model: string;
  endpoint: string;
  isLocal: boolean;
  baseConfig: {
    inferenceScope: "dictationAgent";
    provider?: string;
    lanUrl?: string;
    baseUrl?: string;
    customApiKey?: string;
    disableThinking?: boolean;
    reasoningEffort?: string;
  };
}

function resolveConfiguredPlannerTarget(
  rawSettings: Partial<SettingsState> | null | undefined,
  policyState: PolicyDecisionSnapshot & { localOnly?: boolean; requireSignIn?: boolean },
  getManagedResolution: (setupMode: EnterpriseSetupMode) => ManagedEnterpriseScopeResolution,
  resolveInference: typeof resolveDictationAgentInference
):
  | { ok: true; target: ResolvedConfiguredPlannerTarget }
  | { ok: false; error: string } {
  if (!rawSettings || typeof rawSettings !== "object" || !rawSettings.useDictationAgent) {
    return { ok: false, error: "Voice Assistant is disabled." };
  }
  if (rawSettings.policyBlockedLocalScopes?.includes("dictationAgent")) {
    return {
      ok: false,
      error: "Configured Voice Assistant model is blocked by organization policy.",
    };
  }
  if (!isAgentAllowed(policyState)) {
    return {
      ok: false,
      error: "Voice Assistant is restricted by organization policy.",
    };
  }
  if (policyState.requireSignIn === true && !rawSettings.isSignedIn) {
    return {
      ok: false,
      error: "Organization policy requires signing in before using Voice Assistant.",
    };
  }

  const setupMode: EnterpriseSetupMode =
    rawSettings.enterpriseSetupMode === "manual" ? "manual" : "managed";
  const managed = getManagedResolution(setupMode);
  if (managed.kind === "error") {
    return {
      ok: false,
      error: managed.message || "Managed enterprise AI configuration is unavailable.",
    };
  }

  const settingsForInference = rawSettings as SettingsState;
  const isCloudAgent = Boolean(selectIsCloudDictationAgentMode(settingsForInference));
  const resolved = resolveInference(settingsForInference, { isCloudAgent });
  if (!resolved?.reachable) {
    const signedOutHosted =
      managed.kind !== "managed" &&
      rawSettings.dictationAgentMode === "openwhispr" &&
      !rawSettings.isSignedIn;
    return {
      ok: false,
      error: signedOutHosted
        ? "OpenWhispr Cloud requires sign-in. Sign in or select a local or BYOK model in Voice Assistant settings."
        : "No usable Voice Assistant model is configured.",
    };
  }

  const isManaged = managed.kind === "managed";
  const isSelfHosted = !isManaged && rawSettings.dictationAgentMode === "self-hosted";
  const provider = isSelfHosted ? "lan" : resolved.config.provider?.trim() || "";
  if (!provider) {
    return { ok: false, error: "No Voice Assistant provider is configured." };
  }

  const mode: InferenceMode = isManaged
    ? "enterprise"
    : provider === "lan"
      ? "self-hosted"
      : provider === "openwhispr"
        ? "openwhispr"
        : provider === "local"
          ? "local"
          : isEnterpriseProvider(provider)
            ? "enterprise"
            : "providers";

  if (mode === "openwhispr" && !isCloudAgent) {
    return {
      ok: false,
      error:
        "OpenWhispr Cloud requires sign-in. Sign in or select a local or BYOK model in Voice Assistant settings.",
    };
  }
  if (policyState.localOnly === true && mode !== "local") {
    return {
      ok: false,
      error: "Device policy restricts Voice Assistant inference to local models.",
    };
  }

  const model = resolved.model?.trim() || "";
  if (!model && provider !== "openwhispr" && provider !== "lan") {
    return { ok: false, error: "No Voice Assistant model is selected." };
  }

  let endpoint = "";
  if (provider === "lan") {
    const lanUrl = resolved.config.lanUrl?.trim() || "";
    if (!lanUrl || !isSecureHttpEndpoint(lanUrl)) {
      return { ok: false, error: "Self-hosted Voice Assistant endpoint is missing or insecure." };
    }
    endpoint = lanUrl;
  } else if (provider === "custom") {
    const baseUrl = resolved.config.baseUrl?.trim() || "";
    if (!isValidCustomEndpoint(baseUrl)) {
      return { ok: false, error: "Custom Voice Assistant endpoint is missing or invalid." };
    }
    endpoint = baseUrl;
  }

  if (!isLlmSelectionAllowed(policyState, { mode, provider, model })) {
    return {
      ok: false,
      error: "Configured Voice Assistant model is restricted by organization policy.",
    };
  }

  if (isConfiguredModelRetired(mode, provider, model)) {
    return {
      ok: false,
      error: "Configured Voice Assistant model has been retired. Choose a current model in Settings.",
    };
  }

  return {
    ok: true,
    target: {
      mode,
      provider,
      model,
      endpoint,
      isLocal: provider === "local",
      baseConfig: resolved.config,
    },
  };
}

/**
 * Secret-free snapshot of the active configured Voice Assistant target for HUD
 * press-vs-submit comparison. Returns null when disabled, policy-blocked, or unreachable.
 */
export function getConfiguredPlannerIdentity(
  settings: Partial<SettingsState> = getSettings()
): ConfiguredPlannerIdentity | null {
  const check = resolveConfiguredPlannerTarget(
    settings,
    usePolicyStore.getState(),
    DEFAULT_CONFIGURED_PLANNER_DEPS.getManagedResolution,
    DEFAULT_CONFIGURED_PLANNER_DEPS.resolveInference
  );
  if (!check.ok) return null;
  const { mode, provider, model, endpoint } = check.target;
  return { mode, provider, model, endpoint };
}

/**
 * Detects duplicate member names in any JSON object within an already-parseable
 * JSON string (RFC 8259), preventing JSON.parse's last-key-wins shadowing.
 */
function hasDuplicateJsonObjectKeys(jsonText: string): boolean {
  const stack: Array<Set<string> | null> = [];
  let i = 0;
  const len = jsonText.length;
  while (i < len) {
    const ch = jsonText[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "{") {
      stack.push(new Set<string>());
      i += 1;
      continue;
    }
    if (ch === "[") {
      stack.push(null);
      i += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      stack.pop();
      i += 1;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        const c = jsonText[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      const token = jsonText.slice(start, i);
      while (
        i < len &&
        (jsonText[i] === " " ||
          jsonText[i] === "\t" ||
          jsonText[i] === "\r" ||
          jsonText[i] === "\n")
      ) {
        i += 1;
      }
      if (i < len && jsonText[i] === ":") {
        const top = stack.at(-1);
        if (top) {
          const key = JSON.parse(token) as string;
          if (top.has(key)) return true;
          top.add(key);
        }
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return false;
}

function parseConfiguredPlannerResponse(rawResponse: unknown): ConfiguredDesktopActionPlanResult {
  if (typeof rawResponse !== "string") {
    return {
      ok: false,
      code: "invalid_planner_response",
      error: "Configured planner returned a non-text response.",
    };
  }
  const trimmed = rawResponse.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return {
      ok: false,
      code: "invalid_planner_response",
      error: "Configured planner must return a single JSON object without wrappers or fences.",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      code: "invalid_planner_response",
      error: "Configured planner returned malformed JSON.",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      code: "invalid_planner_response",
      error: "Configured planner response must be a JSON object.",
    };
  }
  if (hasDuplicateJsonObjectKeys(trimmed)) {
    return {
      ok: false,
      code: "invalid_planner_response",
      error: "Configured planner response must not contain duplicate JSON keys.",
    };
  }

  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1) {
    return {
      ok: false,
      code: "invalid_planner_response",
      error: "Configured planner response must contain exactly one key ('proposal' or 'message').",
    };
  }

  if (keys[0] === "proposal") {
    const rawProposal = record.proposal;
    if (!rawProposal || typeof rawProposal !== "object" || Array.isArray(rawProposal)) {
      return {
        ok: false,
        code: "invalid_planner_response",
        error: "Configured planner 'proposal' must be a single action object.",
      };
    }
    const validated = validateSingleProposalBuffer([rawProposal]);
    if (!validated.ok || !validated.intent) {
      return {
        ok: false,
        code: "invalid_planner_response",
        error: validated.error || "Configured planner returned an invalid desktop action proposal.",
      };
    }
    return { ok: true, proposal: validated.intent };
  }

  if (keys[0] === "message") {
    const rawMessage = record.message;
    if (typeof rawMessage !== "string") {
      return {
        ok: false,
        code: "invalid_planner_response",
        error: "Configured planner 'message' must be a string.",
      };
    }
    const message = rawMessage.trim();
    if (!message) {
      return {
        ok: false,
        code: "invalid_planner_response",
        error: "Configured planner 'message' must not be empty.",
      };
    }
    return { ok: true, proposal: null, message };
  }

  return {
    ok: false,
    code: "invalid_planner_response",
    error: "Configured planner response key must be 'proposal' or 'message'.",
  };
}

const ALLOWLISTED_PLANNER_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  OUTPUT_TRUNCATED: "Configured planner output was truncated.",
  EMPTY_OUTPUT: "Configured planner returned an empty response.",
  TIMEOUT: "Configured desktop action planner timed out.",
  ETIMEDOUT: "Configured desktop action planner timed out.",
  NETWORK_ERROR: "Network error while contacting the configured planner.",
  AUTH_FAILED: "Authentication failed for the configured Voice Assistant model.",
  RATE_LIMITED: "Configured Voice Assistant provider rate limit reached.",
  CUSTOM_ENDPOINT_INVALID: "Custom Voice Assistant endpoint is invalid.",
  MODEL_NOT_FOUND: "Configured local Voice Assistant model is not installed.",
  LOCAL_SERVER_UNAVAILABLE: "Local AI server is unavailable.",
});

function sanitizePlannerError(error: unknown): string {
  const code =
    error &&
    typeof error === "object" &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "";
  if (code && Object.hasOwn(ALLOWLISTED_PLANNER_ERROR_MESSAGES, code)) {
    return ALLOWLISTED_PLANNER_ERROR_MESSAGES[code];
  }
  return "Configured desktop action planner failed.";
}

function targetsMatch(
  a: ResolvedConfiguredPlannerTarget,
  b: ResolvedConfiguredPlannerTarget
): boolean {
  return (
    a.mode === b.mode &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.endpoint === b.endpoint
  );
}

export async function planConfiguredDesktopAction(
  utterance: string,
  signal: AbortSignal,
  deps?: Partial<ConfiguredDesktopPlannerDeps>
): Promise<ConfiguredDesktopActionPlanResult> {
  if (signal?.aborted) {
    return {
      ok: false,
      code: "planner_cancelled",
      error: "Desktop action planning was cancelled.",
    };
  }
  const trimmedUtterance = typeof utterance === "string" ? utterance.trim() : "";
  if (!trimmedUtterance) {
    return {
      ok: false,
      code: "invalid_planner_response",
      error: "Utterance must not be empty.",
    };
  }

  const resolvedDeps: ConfiguredDesktopPlannerDeps = {
    ...DEFAULT_CONFIGURED_PLANNER_DEPS,
    ...deps,
  };

  const checkTarget = () =>
    resolveConfiguredPlannerTarget(
      resolvedDeps.getSettings(),
      resolvedDeps.getPolicyState(),
      resolvedDeps.getManagedResolution,
      resolvedDeps.resolveInference
    );

  let policyRevokedError: string | null = null;
  let cancelInFlight: (() => void) | null = null;
  const unsubscribePolicy = resolvedDeps.subscribePolicy(() => {
    const recheck = checkTarget();
    if (recheck.ok === false) {
      policyRevokedError = recheck.error;
      cancelInFlight?.();
    }
  });

  try {
    const pendingManagedRefresh = resolvedDeps.refreshManagedIdentity();
    if (pendingManagedRefresh) {
      try {
        await pendingManagedRefresh;
      } catch {
        if (signal?.aborted) {
          return {
            ok: false,
            code: "planner_cancelled",
            error: "Desktop action planning was cancelled.",
          };
        }
        return {
          ok: false,
          code: "configured_model_unavailable",
          error: "Managed enterprise identity changed before planning could start.",
        };
      }
    }
    if (signal?.aborted) {
      return {
        ok: false,
        code: "planner_cancelled",
        error: "Desktop action planning was cancelled.",
      };
    }

    const initialCheck = checkTarget();
    if (policyRevokedError || initialCheck.ok === false) {
      return {
        ok: false,
        code: "configured_model_unavailable",
        error:
          policyRevokedError ||
          (initialCheck.ok === false
            ? initialCheck.error
            : "Voice Assistant is restricted by organization policy."),
      };
    }
    const { target } = initialCheck;

    let modelStatus: ConfiguredModelStatus;
    try {
      modelStatus = await resolvedDeps.getModelStatus(target.provider, target.mode, target.model);
    } catch {
      modelStatus = { available: false };
    }
    if (signal?.aborted) {
      return {
        ok: false,
        code: "planner_cancelled",
        error: "Desktop action planning was cancelled.",
      };
    }

    const afterStatusCheck = checkTarget();
    if (policyRevokedError || afterStatusCheck.ok === false) {
      return {
        ok: false,
        code: "configured_model_unavailable",
        error:
          policyRevokedError ||
          (afterStatusCheck.ok === false
            ? afterStatusCheck.error
            : "Voice Assistant is restricted by organization policy."),
      };
    }
    if (!targetsMatch(target, afterStatusCheck.target)) {
      return {
        ok: false,
        code: "configured_model_unavailable",
        error: "Configured Voice Assistant model changed before planning could start.",
      };
    }

    if (!modelStatus?.available || modelStatus.retired) {
      return {
        ok: false,
        code: "configured_model_unavailable",
        error:
          modelStatus?.reason ||
          (modelStatus?.retired
            ? "Configured Voice Assistant model has been retired. Choose a current model in Settings."
            : "Configured Voice Assistant model is unavailable."),
      };
    }

    const requestId = resolvedDeps.createRequestId();
    const config: ReasoningConfig = {
      inferenceScope: "dictationAgent",
      requiresAgent: true,
      requireCompleteOutput: true,
      provider: target.provider,
      lanUrl: target.baseConfig.lanUrl,
      baseUrl: target.baseConfig.baseUrl,
      customApiKey: target.baseConfig.customApiKey,
      disableThinking: target.isLocal || Boolean(target.baseConfig.disableThinking ?? true),
      reasoningEffort: target.baseConfig.reasoningEffort,
      systemPrompt: getConfiguredDesktopPlannerPrompt(),
      temperature: 0,
      maxTokens: 4096,
      ...(target.isLocal
        ? {
            responseFormat: {
              type: "json_object" as const,
              schema: CONFIGURED_PLANNER_RESPONSE_SCHEMA,
            },
          }
        : {}),
      requestId,
    };

    const releaseRequest = resolvedDeps.trackRequest(requestId);
    let cancelDispatched = false;
    cancelInFlight = () => {
      if (cancelDispatched) return;
      cancelDispatched = true;
      resolvedDeps.cancelRequest(requestId);
      if (target.isLocal) {
        void Promise.resolve(resolvedDeps.cancelLocalReasoning(requestId)).catch(() => {});
      }
    };

    const onAbort = () => {
      cancelInFlight?.();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (signal?.aborted) {
        cancelInFlight();
        return {
          ok: false,
          code: "planner_cancelled",
          error: "Desktop action planning was cancelled.",
        };
      }

      const preCallCheck = checkTarget();
      if (policyRevokedError || !preCallCheck.ok || !targetsMatch(target, preCallCheck.target)) {
        cancelInFlight();
        return {
          ok: false,
          code: "configured_model_unavailable",
          error:
            policyRevokedError ||
            (preCallCheck.ok === false
              ? preCallCheck.error
              : "Configured Voice Assistant model changed before planning could start."),
        };
      }

      let rawResponse: string;
      try {
        rawResponse = await resolvedDeps.processText(
          JSON.stringify({ user_request: trimmedUtterance }),
          target.model,
          null,
          config
        );
      } catch (error) {
        if (signal?.aborted) {
          return {
            ok: false,
            code: "planner_cancelled",
            error: "Desktop action planning was cancelled.",
          };
        }
        const errCheck = checkTarget();
        const isPolicyThrow =
          Boolean(error) &&
          typeof error === "object" &&
          (error as { code?: unknown }).code === "POLICY_RESTRICTED";
        if (policyRevokedError || errCheck.ok === false || isPolicyThrow) {
          return {
            ok: false,
            code: "configured_model_unavailable",
            error:
              policyRevokedError ||
              (errCheck.ok === false
                ? errCheck.error
                : "Voice Assistant is restricted by organization policy."),
          };
        }
        return {
          ok: false,
          code: "planner_failed",
          error: sanitizePlannerError(error),
        };
      }

      if (signal?.aborted) {
        return {
          ok: false,
          code: "planner_cancelled",
          error: "Desktop action planning was cancelled.",
        };
      }

      const postCheck = checkTarget();
      if (policyRevokedError || postCheck.ok === false) {
        return {
          ok: false,
          code: "configured_model_unavailable",
          error:
            policyRevokedError ||
            (postCheck.ok === false
              ? postCheck.error
              : "Voice Assistant is restricted by organization policy."),
        };
      }

      return parseConfiguredPlannerResponse(rawResponse);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      cancelInFlight = null;
      releaseRequest();
    }
  } finally {
    unsubscribePolicy();
  }
}
