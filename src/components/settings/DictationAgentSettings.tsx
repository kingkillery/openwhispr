import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Monitor } from "../icons";
import { useSettingsStore } from "../../stores/settingsStore";
import type {
  DesktopActionConfigResult,
  OmpkModelSummary,
  OmpkModelUnavailableReason,
} from "../../types/electron";
import {
  isAgentAllowed,
  isModeAllowedByPolicy,
  isScreenContextAllowed,
} from "../../stores/policyRules";
import { usePolicyStore } from "../../stores/policyStore";
import { useManagedScopeResolution } from "../../stores/enterpriseIdentityStore";
import { useScreenRecordingPermission } from "../../hooks/useScreenRecordingPermission";
import { Toggle } from "../ui/toggle";
import { Button } from "../ui/button";
import { SettingsPanel, SettingsPanelRow, SettingsRow, SectionHeader } from "../ui/SettingsSection";
import PermissionCard from "../ui/PermissionCard";
import PromptStudio from "../ui/PromptStudio";
import InferenceConfigEditor from "./InferenceConfigEditor";

export function formatOmpkUnavailableReason(
  reason: OmpkModelUnavailableReason | string | null | undefined
): string | null {
  if (!reason) return null;
  if (reason === "no_native_tools") return "does not support native tool calling";
  if (reason === "unsupported_adapter") return "unsupported adapter";
  return "incompatible with restricted planner";
}

export function formatOmpkPolicyBlockReason(reason: string | null | undefined): string {
  switch (reason) {
    case "policy_remote_model_blocked":
      return "Blocked by organization policy (local-only or remote models disabled).";
    case "policy_blocked":
      return "Blocked by organization policy.";
    case "managed_policy_unresolved":
      return "Blocked until organization policy finishes loading.";
    case "policy_unavailable":
      return "Blocked because policy status is unavailable.";
    default:
      return "Blocked by policy.";
  }
}

export interface DesktopActionSettingsView {
  ompkOptionDisabled: boolean;
  ompkOptionReason: string | null;
  bridgeNotReadyMessage: string | null;
  compatibleCount: number;
  selectedModel: OmpkModelSummary | null;
  selectedModelAbsent: boolean;
  selectedModelIncompatibleReason: string | null;
  emptyCatalogKind: "none" | "empty" | "no_compatible";
}

export function deriveDesktopActionSettingsView({
  configState,
  modelsState,
  selectedModelKey,
}: {
  configState: {
    loading: boolean;
    loaded: boolean;
    error: string | null;
    config: DesktopActionConfigResult | null;
  };
  modelsState: {
    loading: boolean;
    loaded: boolean;
    error: string | null;
    models: OmpkModelSummary[];
  };
  selectedModelKey: string;
}): DesktopActionSettingsView {
  const cfg = configState.config;
  let ompkOptionDisabled = false;
  let ompkOptionReason: string | null = null;

  if (configState.loaded) {
    if (!cfg) {
      ompkOptionDisabled = true;
      ompkOptionReason = configState.error || "Desktop action configuration is unavailable.";
    } else if (!cfg.ompkPlanAllowed) {
      ompkOptionDisabled = true;
      ompkOptionReason = formatOmpkPolicyBlockReason(cfg.ompkPlanReason);
    } else if (!cfg.ompkRestrictedAvailable || !cfg.ompkSidecarReady) {
      ompkOptionDisabled = true;
      ompkOptionReason = "Local OMPK sidecar is not ready.";
    }
  }

  let bridgeNotReadyMessage: string | null = null;
  if (configState.loaded && cfg && !cfg.bridgeReady) {
    const missing =
      Array.isArray(cfg.bridgeMissing) && cfg.bridgeMissing.length > 0
        ? ` (missing: ${cfg.bridgeMissing.join(", ")})`
        : "";
    bridgeNotReadyMessage = `Local desktop action bridge is not ready${missing}. Ensure the pk-suite bridge and Bun runtime are available, then refresh.`;
  }

  const models = Array.isArray(modelsState.models) ? modelsState.models : [];
  const compatibleCount = models.filter((m) => !m.unavailableReason).length;
  const selectedModel = selectedModelKey
    ? models.find((m) => m.key === selectedModelKey) ?? null
    : null;
  const selectedModelAbsent = Boolean(
    selectedModelKey &&
      !selectedModel &&
      modelsState.loaded &&
      !modelsState.loading &&
      !modelsState.error &&
      !ompkOptionDisabled
  );
  const selectedModelIncompatibleReason =
    selectedModel && selectedModel.unavailableReason
      ? formatOmpkUnavailableReason(selectedModel.unavailableReason)
      : null;

  let emptyCatalogKind: "none" | "empty" | "no_compatible" = "none";
  if (modelsState.loaded && !modelsState.loading && !modelsState.error && !ompkOptionDisabled) {
    if (models.length === 0) {
      emptyCatalogKind = "empty";
    } else if (compatibleCount === 0) {
      emptyCatalogKind = "no_compatible";
    }
  }

  return {
    ompkOptionDisabled,
    ompkOptionReason,
    bridgeNotReadyMessage,
    compatibleCount,
    selectedModel,
    selectedModelAbsent,
    selectedModelIncompatibleReason,
    emptyCatalogKind,
  };
}

export default function DictationAgentSettings() {
  const { t } = useTranslation();
  const useDictationAgent = useSettingsStore((s) => s.useDictationAgent);
  const setUseDictationAgent = useSettingsStore((s) => s.setUseDictationAgent);
  const useLocalDesktopActions = useSettingsStore((s) => s.useLocalDesktopActions);
  const setUseLocalDesktopActions = useSettingsStore((s) => s.setUseLocalDesktopActions);
  const localDesktopActionPlanner = useSettingsStore((s) => s.localDesktopActionPlanner);
  const setLocalDesktopActionPlanner = useSettingsStore((s) => s.setLocalDesktopActionPlanner);
  const localDesktopActionOmpkModel = useSettingsStore((s) => s.localDesktopActionOmpkModel);
  const setLocalDesktopActionOmpkModel = useSettingsStore((s) => s.setLocalDesktopActionOmpkModel);
  const isWindows = typeof navigator !== "undefined" && /win/i.test(navigator.platform || navigator.userAgent);
  const voiceAgentScreenContext = useSettingsStore((s) => s.voiceAgentScreenContext);
  const setVoiceAgentScreenContext = useSettingsStore((s) => s.setVoiceAgentScreenContext);
  const useDictationAgentVisionModel = useSettingsStore((s) => s.useDictationAgentVisionModel);
  const setUseDictationAgentVisionModel = useSettingsStore(
    (s) => s.setUseDictationAgentVisionModel
  );
  const {
    isMacOS,
    granted: screenGranted,
    supported: screenSupported,
    needsRelaunch: screenNeedsRelaunch,
    request: requestScreenAccess,
  } = useScreenRecordingPermission();
  const enterpriseSetupMode = useSettingsStore((s) => s.enterpriseSetupMode);
  const managedAgent = useManagedScopeResolution("dictationAgent", enterpriseSetupMode);
  const agentAllowed = usePolicyStore(isAgentAllowed);
  const policyRevision = usePolicyStore((s) => s.revision);
  const screenContextAllowed = usePolicyStore(isScreenContextAllowed);
  const visionOverrideAllowed =
    usePolicyStore((state) => isModeAllowedByPolicy(state, "llm", "providers")) &&
    managedAgent.kind === "manual";
  // Display the effective value: an org that forces the feature off shows the
  // toggle off while the raw preference survives for when the policy lifts.
  const screenContextActive = voiceAgentScreenContext && screenContextAllowed;

  const [desktopConfigState, setDesktopConfigState] = useState<{
    loading: boolean;
    loaded: boolean;
    error: string | null;
    config: DesktopActionConfigResult | null;
  }>({
    loading: false,
    loaded: false,
    error: null,
    config: null,
  });
  const desktopConfigFetchIdRef = useRef(0);
  const [ompkModelsState, setOmpkModelsState] = useState<{
    loading: boolean;
    loaded: boolean;
    error: string | null;
    models: OmpkModelSummary[];
  }>({
    loading: false,
    loaded: false,
    error: null,
    models: [],
  });
  const ompkFetchIdRef = useRef(0);
  const showDesktopActionsSection = useDictationAgent && agentAllowed && isWindows;
  const showOmpkModelPicker =
    showDesktopActionsSection &&
    useLocalDesktopActions &&
    localDesktopActionPlanner === "ompk-restricted";

  const loadDesktopActionConfig = useCallback(async () => {
    const requestId = ++desktopConfigFetchIdRef.current;
    const getConfig = window.electronAPI?.desktopActionGetConfig;
    if (!getConfig) {
      if (requestId === desktopConfigFetchIdRef.current) {
        setDesktopConfigState({
          loading: false,
          loaded: true,
          error: "Desktop action configuration is unavailable.",
          config: null,
        });
      }
      return null;
    }

    setDesktopConfigState((prev) => ({
      ...prev,
      loading: true,
      error: null,
    }));

    try {
      const res = await getConfig();
      if (requestId !== desktopConfigFetchIdRef.current) return null;
      if (!res?.ok) {
        setDesktopConfigState({
          loading: false,
          loaded: true,
          error: res?.error || "Failed to load desktop action configuration.",
          config: null,
        });
        return null;
      }
      setDesktopConfigState({
        loading: false,
        loaded: true,
        error: null,
        config: res,
      });
      return res;
    } catch (err) {
      if (requestId !== desktopConfigFetchIdRef.current) return null;
      setDesktopConfigState({
        loading: false,
        loaded: true,
        error: err instanceof Error ? err.message : "Failed to load desktop action configuration.",
        config: null,
      });
      return null;
    }
  }, []);

  const loadOmpkModels = useCallback(async (refresh = false) => {
    const requestId = ++ompkFetchIdRef.current;
    const listOmpkModels = window.electronAPI?.desktopActionListOmpkModels;
    if (!listOmpkModels) {
      if (requestId === ompkFetchIdRef.current) {
        setOmpkModelsState({
          loading: false,
          loaded: true,
          error: "OMPK model catalog is unavailable.",
          models: [],
        });
      }
      return;
    }

    setOmpkModelsState((prev) => ({
      ...prev,
      loading: true,
      error: null,
    }));

    try {
      const res = await listOmpkModels(refresh ? { refresh: true } : undefined);
      if (requestId !== ompkFetchIdRef.current) return;
      if (!res?.ok) {
        setOmpkModelsState({
          loading: false,
          loaded: true,
          error: res?.error || "Failed to load OMPK models.",
          models: [],
        });
        return;
      }
      const models = Array.isArray(res.models) ? res.models : [];
      setOmpkModelsState({
        loading: false,
        loaded: true,
        error: null,
        models,
      });
    } catch (err) {
      if (requestId !== ompkFetchIdRef.current) return;
      setOmpkModelsState({
        loading: false,
        loaded: true,
        error: err instanceof Error ? err.message : "Failed to load OMPK models.",
        models: [],
      });
    }
  }, []);

  useEffect(() => {
    if (!isWindows) {
      desktopConfigFetchIdRef.current += 1;
      return;
    }
    void loadDesktopActionConfig();
    return () => {
      desktopConfigFetchIdRef.current += 1;
    };
  }, [
    isWindows,
    showDesktopActionsSection,
    useLocalDesktopActions,
    localDesktopActionPlanner,
    policyRevision,
    loadDesktopActionConfig,
  ]);

  useEffect(() => {
    if (!showOmpkModelPicker) {
      ompkFetchIdRef.current += 1;
      setOmpkModelsState((prev) =>
        prev.loading || prev.loaded || prev.error
          ? { ...prev, loading: false, loaded: false, error: null }
          : prev
      );
      return;
    }
    void loadOmpkModels(false);
    return () => {
      ompkFetchIdRef.current += 1;
    };
  }, [showOmpkModelPicker, policyRevision, loadOmpkModels]);

  const desktopActionView = deriveDesktopActionSettingsView({
    configState: desktopConfigState,
    modelsState: ompkModelsState,
    selectedModelKey: localDesktopActionOmpkModel,
  });
  const hasSelectedOmpkModel =
    !localDesktopActionOmpkModel || Boolean(desktopActionView.selectedModel);

  const handleRefreshOmpk = useCallback(() => {
    void loadDesktopActionConfig();
    void loadOmpkModels(true);
  }, [loadDesktopActionConfig, loadOmpkModels]);

  const handleScreenContextToggle = useCallback(
    (enabled: boolean) => {
      setVoiceAgentScreenContext(enabled);
      // Keeps the dictation overlay out of its own screenshots.
      window.electronAPI?.setScreenContextEnabled?.(enabled);
      if (enabled && isMacOS && !screenGranted) {
        void requestScreenAccess();
      }
    },
    [setVoiceAgentScreenContext, isMacOS, screenGranted, requestScreenAccess]
  );

  return (
    <div className="space-y-4">
      <SettingsPanel>
        <SettingsPanelRow>
          <SettingsRow
            label={t("dictationAgent.enabled")}
            description={
              agentAllowed ? t("dictationAgent.enabledDescription") : t("common.managedByOrg")
            }
          >
            <Toggle
              ariaLabel={t("dictationAgent.enabled")}
              checked={useDictationAgent}
              onChange={setUseDictationAgent}
              disabled={!agentAllowed}
            />
          </SettingsRow>
        </SettingsPanelRow>
      </SettingsPanel>

      {useDictationAgent && <InferenceConfigEditor scope="dictationAgent" />}

      {useDictationAgent && agentAllowed && isWindows && (
        <div className="border-t border-border/70 pt-6 space-y-3">
          <SectionHeader
            title="Local desktop actions"
            description="Run bounded Windows desktop actions on pk via the local pk-suite bridge. Local describes execution, not necessarily model inference."
          />
          <SettingsPanel>
            <SettingsPanelRow>
              <SettingsRow
                label="Enable local desktop actions"
                description="Divert fresh assistant voice submissions to the local desktop action controller. Ordinary dictation and hosted connectors remain unchanged."
              >
                <Toggle
                  checked={useLocalDesktopActions}
                  onChange={setUseLocalDesktopActions}
                  disabled={!agentAllowed}
                />
              </SettingsRow>
            </SettingsPanelRow>
            {useLocalDesktopActions && desktopActionView.bridgeNotReadyMessage && (
              <SettingsPanelRow>
                <div className="flex items-start justify-between gap-3">
                  <p className="text-xs text-destructive">
                    {desktopActionView.bridgeNotReadyMessage}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void loadDesktopActionConfig()}
                    disabled={desktopConfigState.loading}
                    className="h-7 shrink-0 px-2 text-xs"
                  >
                    {desktopConfigState.loading ? "Checking..." : "Refresh"}
                  </Button>
                </div>
              </SettingsPanelRow>
            )}
            {useLocalDesktopActions && (
              <SettingsPanelRow>
                <SettingsRow
                  label="Action planner"
                  description="Explicitly choose the planner interpreter. No automatic provider fallback."
                >
                  <select
                    aria-label="Action planner"
                    value={localDesktopActionPlanner}
                    onChange={(e) => {
                      const next =
                        e.target.value === "ompk-restricted"
                          ? "ompk-restricted"
                          : "openwhispr-config";
                      if (next === "ompk-restricted" && desktopActionView.ompkOptionDisabled) {
                        return;
                      }
                      setLocalDesktopActionPlanner(next);
                    }}
                    className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
                  >
                    <option value="openwhispr-config">OpenWhispr configured model (default)</option>
                    <option
                      value="ompk-restricted"
                      disabled={desktopActionView.ompkOptionDisabled}
                    >
                      Restricted OMPK planner
                      {desktopActionView.ompkOptionDisabled ? " (unavailable)" : ""}
                    </option>
                  </select>
                </SettingsRow>
                {desktopActionView.ompkOptionReason && (
                  <p className="mt-2 text-xs text-warning">
                    Restricted OMPK planner unavailable: {desktopActionView.ompkOptionReason}
                  </p>
                )}
              </SettingsPanelRow>
            )}
            {useLocalDesktopActions && localDesktopActionPlanner === "ompk-restricted" && (
              <SettingsPanelRow>
                <SettingsRow
                  label="OMPK model"
                  description="Select an authenticated, tool-capable OMPK model for the restricted desktop-action planner."
                >
                  <div className="flex items-center gap-2">
                    <select
                      aria-label="OMPK model"
                      value={localDesktopActionOmpkModel}
                      disabled={desktopActionView.ompkOptionDisabled}
                      onChange={(e) => {
                        const nextKey = e.target.value;
                        if (nextKey) {
                          const matched = ompkModelsState.models.find((m) => m.key === nextKey);
                          if (matched?.unavailableReason) return;
                        }
                        setLocalDesktopActionOmpkModel(nextKey);
                      }}
                      className="h-8 max-w-[260px] rounded-md border border-border bg-background px-2 text-xs text-foreground"
                    >
                      <option value="">First compatible OMPK model</option>
                      {localDesktopActionOmpkModel && !hasSelectedOmpkModel && (
                        <option value={localDesktopActionOmpkModel} disabled>
                          {localDesktopActionOmpkModel}
                          {desktopActionView.selectedModelAbsent ? " (unavailable)" : ""}
                        </option>
                      )}
                      {ompkModelsState.models.map((m) => {
                        const reasonText = formatOmpkUnavailableReason(m.unavailableReason);
                        return (
                          <option
                            key={m.key}
                            value={m.key}
                            disabled={Boolean(m.unavailableReason)}
                          >
                            {m.provider} / {m.name}
                            {reasonText ? ` (${reasonText})` : ""}
                          </option>
                        );
                      })}
                    </select>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleRefreshOmpk}
                      disabled={ompkModelsState.loading || desktopConfigState.loading}
                      className="h-8 px-2.5 text-xs"
                    >
                      {ompkModelsState.loading || desktopConfigState.loading
                        ? "Refreshing..."
                        : "Refresh"}
                    </Button>
                  </div>
                </SettingsRow>
                {!desktopActionView.ompkOptionDisabled && ompkModelsState.error && (
                  <p className="mt-2 text-xs text-destructive">{ompkModelsState.error}</p>
                )}
                {desktopActionView.emptyCatalogKind === "empty" && (
                  <p className="mt-2 text-xs text-destructive">
                    No authenticated OMPK models found. Configure a provider in OMPK and refresh.
                  </p>
                )}
                {desktopActionView.emptyCatalogKind === "no_compatible" && (
                  <p className="mt-2 text-xs text-destructive">
                    No compatible OMPK models found. Authenticated models in OMPK must support
                    native tool calling on a supported direct API adapter.
                  </p>
                )}
                {desktopActionView.selectedModelAbsent && (
                  <p className="mt-2 text-xs text-warning">
                    Saved model "{localDesktopActionOmpkModel}" is no longer available in OMPK.
                    Choose another model or refresh.
                  </p>
                )}
                {desktopActionView.selectedModelIncompatibleReason && (
                  <p className="mt-2 text-xs text-warning">
                    Saved model "{localDesktopActionOmpkModel}" cannot be used with the restricted
                    planner ({desktopActionView.selectedModelIncompatibleReason}). Choose a
                    compatible model or refresh.
                  </p>
                )}
              </SettingsPanelRow>
            )}
          </SettingsPanel>
        </div>
      )}

      {/* Screen context is a voice-agent sub-feature: hidden when an org
          blocks the agent, since enabling it would grant screen-capture
          permission for a route that can never run. */}
      {useDictationAgent && agentAllowed && (
        <div className="border-t border-default/70 pt-6 space-y-3">
          <SectionHeader
            title={t("dictationAgent.screenContext.title")}
            description={t("dictationAgent.screenContext.description")}
          />
          <SettingsPanel>
            <SettingsPanelRow>
              <SettingsRow
                label={t("dictationAgent.screenContext.enable")}
                description={
                  !screenContextAllowed
                    ? t("common.managedByOrg")
                    : screenSupported
                      ? t("dictationAgent.screenContext.enableDescription")
                      : t("dictationAgent.screenContext.unsupported")
                }
              >
                <Toggle
                  ariaLabel={t("dictationAgent.screenContext.enable")}
                  checked={screenContextActive}
                  onChange={handleScreenContextToggle}
                  disabled={!screenSupported || !screenContextAllowed}
                />
              </SettingsRow>
            </SettingsPanelRow>
            {screenContextActive && visionOverrideAllowed && (
              <SettingsPanelRow>
                <SettingsRow
                  label={t("dictationAgent.screenContext.visionModel")}
                  description={t("dictationAgent.screenContext.visionModelDescription")}
                >
                  <Toggle
                    ariaLabel={t("dictationAgent.screenContext.visionModel")}
                    checked={useDictationAgentVisionModel}
                    onChange={setUseDictationAgentVisionModel}
                  />
                </SettingsRow>
              </SettingsPanelRow>
            )}
          </SettingsPanel>
          {screenContextActive && isMacOS && !screenGranted && (
            <PermissionCard
              icon={Monitor}
              title={t("dictationAgent.screenContext.permissionTitle")}
              description={t("dictationAgent.screenContext.permissionDescription")}
              granted={false}
              onRequest={requestScreenAccess}
              buttonText={t("onboarding.permissions.grantAccess")}
            />
          )}
          {screenContextActive && isMacOS && screenNeedsRelaunch && (
            <p className="text-[11px] text-amber/80 leading-snug">
              {t("dictationAgent.screenContext.relaunchHint")}
            </p>
          )}
          {screenContextActive && visionOverrideAllowed && useDictationAgentVisionModel && (
            <InferenceConfigEditor scope="dictationAgentVision" allowedModes={["providers"]} />
          )}
        </div>
      )}

      {useDictationAgent && (
        <div className="border-t border-default/70 pt-6">
          <SectionHeader
            title={t("dictationAgent.prompt.title")}
            description={t("dictationAgent.prompt.description")}
          />
          <PromptStudio kind="dictationAgent" />
        </div>
      )}
    </div>
  );
}
