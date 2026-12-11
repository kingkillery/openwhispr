import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/utils";
import { BrandMarkIcon } from "../dictation/BrandMarkIcon";
import AssistantNoteUndoListener from "../notes/AssistantNoteUndoListener";
import { mirrorActiveAccountScope } from "../../lib/accountScopeMirror";
import { subscribeAuthBoundary } from "../../lib/authRequestContext";
import { usePolicyStore } from "../../stores/policyStore";
import {
  isInferenceRouteCurrent,
  subscribeInferenceRouteChange,
} from "../../stores/enterpriseIdentityStore";
import { isAgentAllowed, isScreenContextAllowed } from "../../stores/policyRules";
import { getSettings, isCloudDictationAgentMode } from "../../stores/settingsStore";
import { resolveAgentAccessRefusal } from "../../helpers/agentAccessPolicy";
import { resolveDictationAgentInference } from "../../helpers/dictationAgentInference";
import {
  CARDS_WITHOUT_DISMISS,
  answerWithText,
  useAgentInteractionStore,
} from "../../stores/agentInteractionStore";
import {
  approvalKey,
  approveAction,
  cancelApproval,
  updateApprovalDraft,
  useConnectorApprovalStore,
} from "../../stores/connectorApprovalStore";
import { approvalCardFields } from "../../utils/approvalCardFields";
import { spokenCardReply } from "../../utils/spokenCardReply";
import { editSelectedText } from "../../services/editSelectedText";
import {
  formatDesktopActionOutcome,
  getConfiguredPlannerIdentity,
  planConfiguredDesktopAction,
  validateSingleProposalBuffer,
  type ConfiguredPlannerIdentity,
  type DesktopActionPublicState,
  type LocalDesktopActionPlanner,
} from "../../services/desktopActionPlanner";
import { getPlatform } from "../../utils/platform";
import { getSelectionCaptureDisposition } from "../../helpers/selectionEditing";
import { markdownToPlainText } from "../../helpers/markdownToPlainText";
import type { ToneAppCategory } from "../../config/toneStyle";
import { useSkillApprovalStore } from "../../stores/skillApprovalStore";
import { useNoteApprovalStore } from "../../stores/noteApprovalStore";
import { INTERACTION_TOOL_NAMES } from "../../services/tools/interactionTools";
import type { ChatImageAttachment, Message } from "../chat/types";
import { unsentForkContext, type AgentSelectionContext } from "../../utils/agentSelectionContext";
import type { AgentWindowCommand, AgentWindowLayout } from "../../types/electron";
import {
  agentWindowReducer,
  awaitsTypedAnswer,
  findPendingCard,
  findPendingCards,
  INITIAL_AGENT_WINDOW_STATE,
  resolveAgentPillControls,
  shownMessages,
  voiceReplyCard,
  type AgentPillButton,
  type AgentPillPlacement,
  type AgentPillStatus,
  type AgentWindowAction,
  type AgentWindowState,
  type PendingCard,
} from "./agentWindowState";
import { useAgentSurface } from "./useAgentSurface";
import { useAgentVoice, type AgentVoiceIntent } from "./useAgentVoice";
import { useAgentChat } from "./useAgentChat";
import { useReadAloud } from "./useReadAloud";
import { useAnswerNudge } from "./useAnswerNudge";
import { AgentPill } from "./AgentPill";
import { AgentComposer } from "./AgentComposer";
import { AgentModal, type AgentModalGlow } from "./AgentModal";
import { AgentMessageList } from "./AgentMessages";
import { ToolCallCard } from "../chat/ChatMessage";
import { SkillChip } from "../chat/SkillChip";
import { SelectedContextBlock } from "./AgentContext";

// How long a spoken request waits for the press-time selection and screenshot.
const PRESS_CAPTURE_WAIT_MS = 3000;
// How long a new step may take to show the card it asks with.
const STEP_SETTLE_MS = 300;
const NOTICE_MS = 5000;
// Notices about a voice take, never about the turn it may run beside.
const TAKE_NOTICES: ReadonlySet<string> = new Set([
  "agentWindow.notices.nothingHeard",
  "agentWindow.notices.transcriptionFailed",
  "agentWindow.notices.micUnavailable",
  "agentWindow.notices.dictationActive",
  "agentWindow.notices.answerAgain",
]);

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const DESKTOP_ACTION_STATES = new Set<DesktopActionPublicState["state"]>([
  "idle",
  "captured",
  "planning",
  "prepared",
  "waiting-for-user",
  "executing",
  "verified",
  "denied",
  "cancelled",
  "failed",
  "uncertain",
  "unavailable",
]);

const DESKTOP_ACTION_BOARD_STATUSES = new Set<
  NonNullable<DesktopActionPublicState["boardStatus"]>
>(["logged", "not_logged", "log_unknown", "skipped"]);

const TERMINAL_DESKTOP_ACTION_STATES = new Set<DesktopActionPublicState["state"]>([
  "verified",
  "denied",
  "cancelled",
  "failed",
  "uncertain",
  "unavailable",
]);

const CANCELLED_ACTION_CODES = new Set([
  "user_cancelled",
  "cancelled",
  "timeout",
  "turn_expired",
  "approval_expired",
  "policy_revoked",
  "policy_blocked",
  "policy_remote_model_blocked",
  "managed_policy_unresolved",
  "settings_changed",
  "planner_cancelled",
  "superseded",
  "window_closed",
  "focus_lost",
  "stale_decision",
]);

const UNAVAILABLE_ACTION_CODES = new Set([
  "unsupported",
  "no_captured_target",
  "configured_model_unavailable",
  "ompk_planner_unavailable",
  "ompk_sidecar_unavailable",
  "model_unavailable",
  "model_incompatible",
  "dialog_unavailable",
  "turn_unavailable",
  "ipc_unavailable",
  "agent_window_unavailable",
  "unsupported_platform",
]);

const UNCERTAIN_ACTION_CODES = new Set([
  "transport_lost_after_dispatch",
  "execution_timeout",
  "cancelled_after_dispatch",
  "uncertain",
]);

interface DesktopActionTakeSnapshot {
  planner: LocalDesktopActionPlanner;
  ompkModel: string;
  configuredIdentity: ConfiguredPlannerIdentity | null;
  useLocalDesktopActions: boolean;
  useDictationAgent: boolean;
  rawDictationMode: string;
  rawDictationProvider: string;
  rawDictationModel: string;
  rawCloudBaseUrl: string;
  rawRemoteUrl: string;
  policyRevision: number;
  policyLocalOnly: boolean;
  policyRequireSignIn: boolean;
}

interface PendingDesktopActionTake {
  take: number;
  turnId: string | null;
  snapshot: DesktopActionTakeSnapshot;
  terminalState: DesktopActionPublicState | null;
}

interface InFlightDesktopAction {
  runId: number;
  turnId: string;
  abortController: AbortController;
  cancelled: boolean;
  settled: boolean;
  cleanup: (() => void) | null;
}

function isWindowsDesktopPlatform(): boolean {
  if (typeof window !== "undefined" && typeof window.electronAPI?.getPlatform === "function") {
    return window.electronAPI.getPlatform() === "win32";
  }
  return getPlatform() === "win32";
}

function isLocalDesktopActionRoute(settings = getSettings()): boolean {
  return Boolean(
    isWindowsDesktopPlatform() &&
      settings.useLocalDesktopActions &&
      (settings.localDesktopActionPlanner === "openwhispr-config" ||
        settings.localDesktopActionPlanner === "ompk-restricted")
  );
}

function sameConfiguredPlannerIdentity(
  a: ConfiguredPlannerIdentity | null,
  b: ConfiguredPlannerIdentity | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.mode === b.mode &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.endpoint === b.endpoint
  );
}

function captureDesktopActionSnapshot(
  settings = getSettings(),
  policy = usePolicyStore.getState()
): DesktopActionTakeSnapshot {
  const planner: LocalDesktopActionPlanner =
    settings.localDesktopActionPlanner === "ompk-restricted"
      ? "ompk-restricted"
      : "openwhispr-config";
  return {
    planner,
    ompkModel: planner === "ompk-restricted" ? settings.localDesktopActionOmpkModel.trim() : "",
    configuredIdentity:
      planner === "openwhispr-config" ? getConfiguredPlannerIdentity(settings) : null,
    useLocalDesktopActions: Boolean(settings.useLocalDesktopActions),
    useDictationAgent: Boolean(settings.useDictationAgent),
    rawDictationMode: String(settings.dictationAgentMode || ""),
    rawDictationProvider: String(settings.dictationAgentProvider || ""),
    rawDictationModel: String(settings.dictationAgentModel || "").trim(),
    rawCloudBaseUrl: String(settings.dictationAgentCloudBaseUrl || "").trim(),
    rawRemoteUrl: String(settings.dictationAgentRemoteUrl || "").trim(),
    policyRevision: typeof policy.revision === "number" ? policy.revision : 0,
    policyLocalOnly: Boolean(policy.localOnly),
    policyRequireSignIn: Boolean(policy.requireSignIn),
  };
}

function rawPlannerSettingsUnchanged(
  snapshot: DesktopActionTakeSnapshot,
  settings = getSettings()
): boolean {
  if (Boolean(settings.useLocalDesktopActions) !== snapshot.useLocalDesktopActions) return false;
  if (settings.localDesktopActionPlanner !== snapshot.planner) return false;
  if (snapshot.planner === "ompk-restricted") {
    return settings.localDesktopActionOmpkModel.trim() === snapshot.ompkModel;
  }
  return (
    Boolean(settings.useDictationAgent) === snapshot.useDictationAgent &&
    String(settings.dictationAgentMode || "") === snapshot.rawDictationMode &&
    String(settings.dictationAgentProvider || "") === snapshot.rawDictationProvider &&
    String(settings.dictationAgentModel || "").trim() === snapshot.rawDictationModel &&
    String(settings.dictationAgentCloudBaseUrl || "").trim() === snapshot.rawCloudBaseUrl &&
    String(settings.dictationAgentRemoteUrl || "").trim() === snapshot.rawRemoteUrl
  );
}

function isDesktopActionPolicyRevoked(
  snapshot: DesktopActionTakeSnapshot,
  policy = usePolicyStore.getState(),
  settings = getSettings()
): boolean {
  const revisionChanged =
    typeof policy.revision === "number" && policy.revision !== snapshot.policyRevision;
  const localOnlyBlocked =
    Boolean(policy.localOnly) &&
    (snapshot.planner === "ompk-restricted" || snapshot.configuredIdentity?.mode !== "local");
  const signInBlocked = Boolean(policy.requireSignIn) && !settings.isSignedIn;
  if (localOnlyBlocked && !snapshot.policyLocalOnly) return true;
  if (signInBlocked && !snapshot.policyRequireSignIn) return true;
  if (
    snapshot.planner === "openwhispr-config" &&
    rawPlannerSettingsUnchanged(snapshot, settings) &&
    !sameConfiguredPlannerIdentity(
      snapshot.configuredIdentity,
      getConfiguredPlannerIdentity(settings)
    )
  ) {
    return true;
  }
  return revisionChanged && (localOnlyBlocked || signInBlocked);
}

function matchesDesktopActionSnapshot(
  snapshot: DesktopActionTakeSnapshot,
  settings = getSettings()
): boolean {
  if (!isLocalDesktopActionRoute(settings)) return false;
  if (settings.localDesktopActionPlanner !== snapshot.planner) return false;
  if (snapshot.planner === "ompk-restricted") {
    return settings.localDesktopActionOmpkModel.trim() === snapshot.ompkModel;
  }
  const currentIdentity = getConfiguredPlannerIdentity(settings);
  if (!sameConfiguredPlannerIdentity(snapshot.configuredIdentity, currentIdentity)) {
    return false;
  }
  if (snapshot.configuredIdentity === null && currentIdentity === null) {
    return rawPlannerSettingsUnchanged(snapshot, settings);
  }
  return true;
}

function cancelDesktopActionTurnId(turnId: string | null | undefined): void {
  if (turnId) {
    void window.electronAPI?.desktopActionCancel?.({ turnId }).catch(() => {});
  }
}

function toDesktopActionPublicState(raw: unknown): DesktopActionPublicState | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.state !== "string" ||
    !DESKTOP_ACTION_STATES.has(candidate.state as DesktopActionPublicState["state"])
  ) {
    return null;
  }
  const boardStatus =
    typeof candidate.boardStatus === "string" &&
    DESKTOP_ACTION_BOARD_STATUSES.has(
      candidate.boardStatus as NonNullable<DesktopActionPublicState["boardStatus"]>
    )
      ? (candidate.boardStatus as DesktopActionPublicState["boardStatus"])
      : null;
  return {
    state: candidate.state as DesktopActionPublicState["state"],
    turnId: typeof candidate.turnId === "string" ? candidate.turnId : null,
    actionId: typeof candidate.actionId === "string" ? candidate.actionId : null,
    code: typeof candidate.code === "string" ? candidate.code : null,
    targetAlias:
      typeof candidate.targetAlias === "string" && candidate.targetAlias
        ? candidate.targetAlias
        : "pk",
    evidenceCode: typeof candidate.evidenceCode === "string" ? candidate.evidenceCode : null,
    boardStatus,
    preview:
      candidate.preview && typeof candidate.preview === "object"
        ? (candidate.preview as Record<string, unknown>)
        : null,
    requiresApproval: Boolean(candidate.requiresApproval),
    ...(typeof candidate.hasCapturedTarget === "boolean"
      ? { hasCapturedTarget: candidate.hasCapturedTarget }
      : {}),
  };
}

function extractDesktopActionState(response: unknown): DesktopActionPublicState | null {
  if (!response || typeof response !== "object") return null;
  return toDesktopActionPublicState((response as Record<string, unknown>).state);
}

function buildFallbackDesktopActionState(
  turnId: string | null,
  code: string | null | undefined,
  actionId: string | null = null
): DesktopActionPublicState {
  const normalizedCode = code || "failed";
  const state: DesktopActionPublicState["state"] =
    normalizedCode === "user_denied" || normalizedCode === "denied"
      ? "denied"
      : CANCELLED_ACTION_CODES.has(normalizedCode)
        ? "cancelled"
        : UNAVAILABLE_ACTION_CODES.has(normalizedCode)
          ? "unavailable"
          : UNCERTAIN_ACTION_CODES.has(normalizedCode)
            ? "uncertain"
            : "failed";
  return {
    state,
    turnId,
    actionId,
    code: normalizedCode,
    targetAlias: "pk",
    evidenceCode: null,
    boardStatus: null,
    preview: null,
    requiresApproval: false,
  };
}


interface RequestExtras {
  selectedContext?: AgentSelectionContext | null;
  attachment?: ChatImageAttachment | null;
  /** Another app's writable field from the press, with nothing selected: the answer is typed there. */
  caretSessionId?: string;
  /** Carries on a turn that paused at the step cap, which keeps that turn's press. */
  continues?: boolean;
}

type SelectionEditTarget =
  | { kind: "external"; sessionId: string; text: string; appCategory: ToneAppCategory | null }
  | {
      kind: "approval";
      key: string;
      actionId: string;
      field: "body" | "subject";
      draftValue: string;
      value: string;
      start: number;
      end: number;
      text: string;
      appCategory: ToneAppCategory;
    };

function selectedApprovalField(): SelectionEditTarget | null {
  const field = document.activeElement;
  if (!(field instanceof window.HTMLTextAreaElement || field instanceof window.HTMLInputElement))
    return null;
  const name = field.getAttribute("data-approval-field");
  if (name !== "body" && name !== "subject") return null;
  const key = field.closest("[data-approval-card]")?.getAttribute("data-approval-card");
  if (!key) return null;
  const entry = useConnectorApprovalStore.getState().entries[key];
  if (!entry || entry.reconnect || (entry.state !== "pending" && !entry.awaitingRetry)) return null;
  if (entry.preview.verbKey !== "email" && entry.preview.verbKey !== "slackPost") return null;
  const start = field.selectionStart ?? 0;
  const end = field.selectionEnd ?? start;
  if (start === end) return null;
  const draftValue = entry.draft.fields?.[name] ?? (name === "body" ? entry.draft.body : undefined);
  if (typeof draftValue !== "string") return null;
  return {
    kind: "approval",
    key,
    actionId: entry.actionId,
    field: name,
    draftValue,
    value: field.value,
    start,
    end,
    text: field.value.slice(start, end),
    appCategory: entry.preview.verbKey === "email" ? "email" : "work",
  };
}

// The take answering a waiting card, and what that card held when it began.
interface ReplyTake {
  cardId: string;
  actionId?: string;
  step?: number;
  /** What the user had picked or typed for the question on screen. */
  input?: string;
}

function questionInput(key: string): string | undefined {
  const entry = useAgentInteractionStore.getState().entries[key];
  if (entry?.payload.kind !== "questions") return undefined;
  const id = entry.payload.questions[entry.step]?.id ?? "";
  return JSON.stringify([entry.draft[id] ?? null, entry.typedAnswers[id] ?? null]);
}

// A spoken reply to the waiting card: a question takes the words as its
// answer, unless the user picked or typed one on the card meanwhile; an
// answer card takes a clear yes as Send and a clear no as Cancel, only while
// it holds the action it held when the take began.
function replyToCard(card: PendingCard, text: string, take: ReplyTake): boolean {
  if (card.interaction === "questions") {
    if (questionInput(card.key) !== take.input) return false;
    answerWithText(card.key, text);
    return true;
  }
  const entry = useConnectorApprovalStore.getState().entries[card.key];
  const reply = spokenCardReply(text);
  if (!entry || entry.actionId !== take.actionId || !reply) return false;
  if (reply === "no") cancelApproval(card.key);
  else if (approvalCardFields(entry).sendBlocked) return false;
  else void approveAction(card.key);
  return true;
}

async function captureRequestScreen(): Promise<ChatImageAttachment | null> {
  if (!getSettings().voiceAgentScreenContext || !isScreenContextAllowed(usePolicyStore.getState()))
    return null;
  try {
    const preuploadCloud = isCloudDictationAgentMode();
    const image = await Promise.race([
      preuploadCloud
        ? window.electronAPI?.captureScreenContext?.({ preuploadCloud: true })
        : window.electronAPI?.captureScreenContext?.(),
      delay(PRESS_CAPTURE_WAIT_MS).then(() => null),
    ]);
    return image
      ? {
          image: image.data,
          mediaType: image.mediaType,
          ...(image.activeWindow ? { activeWindow: image.activeWindow } : {}),
        }
      : null;
  } catch {
    return null;
  }
}

/**
 * The agent window's root (`?agent=true`): the pill, the composer above it and
 * the modal, over one running chat. Recording, the turn, the draft and the
 * selected context all live here, so they survive every layout change.
 */
export default function AgentWindow() {
  const { t, i18n } = useTranslation();
  // Kept in a ref as well, so a request built after an await sees the latest.
  const [state, setState] = useState<AgentWindowState>(INITIAL_AGENT_WINDOW_STATE);
  const [desktopActionStatus, setDesktopActionStatus] = useState<string | null>(null);
  const stateRef = useRef(state);
  const dispatch = useCallback((action: AgentWindowAction) => {
    if (
      action.type === "useVoice" ||
      action.type === "submitted" ||
      action.type === "held" ||
      action.type === "hide" ||
      (action.type === "notice" && action.notice !== null) ||
      ((action.type === "show" || action.type === "useKeyboard") &&
        !inFlightDesktopActionRef.current)
    ) {
      setDesktopActionStatus(null);
    }
    stateRef.current = agentWindowReducer(stateRef.current, action);
    setState(stateRef.current);
  }, []);
  const agentAllowed = usePolicyStore(isAgentAllowed);
  const policyStatus = usePolicyStore((policy) => policy.status);
  const policyResolved =
    policyStatus === "idle" || policyStatus === "managed" || policyStatus === "unmanaged";
  // An i18n key explaining why the assistant can't run, shown in the modal.
  const [refusal, setRefusal] = useState<string | null>(null);

  // The sandboxed window can't resolve a session; policy follows main's account.
  useEffect(() => mirrorActiveAccountScope(), []);

  const onRegenerateFailed = useCallback(
    () => dispatch({ type: "notice", notice: "agentWindow.notices.regenerateFailed" }),
    [dispatch]
  );
  const chat = useAgentChat({ onRegenerateFailed });
  const {
    busy: chatBusy,
    cancel: cancelTurn,
    conversationId,
    fork,
    forkOrigin,
    messages,
    newChat: startNewChat,
    regenerate: regenerateReply,
    switchChat: openChat,
  } = chat;
  const [editingSelection, setEditingSelection] = useState(false);
  const [runningDesktopAction, setRunningDesktopAction] = useState(false);
  const [desktopActionTakePending, setDesktopActionTakePending] = useState(false);
  const [desktopActionEscapable, setDesktopActionEscapable] = useState(false);
  const mountedRef = useRef(true);
  const desktopActionTurnIdRef = useRef<PendingDesktopActionTake | null>(null);
  const desktopActionTakeNumbersRef = useRef(new Set<number>());
  const inFlightDesktopActionRef = useRef<InFlightDesktopAction | null>(null);
  const desktopActionRunSeqRef = useRef(0);
  const busy = chatBusy || editingSelection || runningDesktopAction;
  const chatBusyRef = useRef(chatBusy);
  chatBusyRef.current = chatBusy;
  const editTargetRef = useRef<SelectionEditTarget | null>(null);
  const caretRef = useRef<{ press: number; sessionId: string } | null>(null);
  const caretDeliveryRef = useRef<string | null>(null);
  const cancelCaretDelivery = useCallback((): void => {
    const sessionIds = new Set([caretRef.current?.sessionId, caretDeliveryRef.current]);
    caretRef.current = null;
    caretDeliveryRef.current = null;
    for (const sessionId of sessionIds) {
      if (sessionId) void window.electronAPI?.cancelSelectionEdit?.(sessionId).catch(() => {});
    }
  }, []);
  // Set once the surface exists, below: a pasted answer hides the window and keeps the chat.
  const hideKeepingChatRef = useRef<() => void>(() => {});
  const selectionEditRef = useRef<AbortController | null>(null);
  const showDesktopActionStatus = useCallback(
    (message: string | null) => {
      if (!mountedRef.current) return;
      if (message !== null && stateRef.current.notice !== null) {
        dispatch({ type: "notice", notice: null });
      }
      setDesktopActionStatus(message);
    },
    [dispatch]
  );
  const cancelPendingDesktopActionTake = useCallback((): void => {
    const pending = desktopActionTurnIdRef.current;
    desktopActionTurnIdRef.current = null;
    if (mountedRef.current) setDesktopActionTakePending(false);
    cancelDesktopActionTurnId(pending?.turnId);
  }, []);
  const cancelDesktopAction = useCallback(
    (showCancelledNotice: boolean): void => {
      const active = inFlightDesktopActionRef.current;
      if (!active) return;
      active.cancelled = true;
      active.abortController.abort("user_cancelled");
      active.cleanup?.();
      inFlightDesktopActionRef.current = null;
      busyRef.current = chatBusyRef.current || Boolean(selectionEditRef.current);
      if (mountedRef.current) {
        setRunningDesktopAction(false);
        setDesktopActionEscapable(false);
      }
      const cancelPromise = window.electronAPI?.desktopActionCancel?.({ turnId: active.turnId });
      if (!showCancelledNotice) {
        void Promise.resolve(cancelPromise).catch(() => {});
        return;
      }
      const fallback = formatDesktopActionOutcome(
        buildFallbackDesktopActionState(active.turnId, "user_cancelled")
      );
      void Promise.resolve(cancelPromise)
        .then((res) => {
          if (
            !mountedRef.current ||
            desktopActionRunSeqRef.current !== active.runId ||
            !stateRef.current.visible
          ) {
            return;
          }
          const cancelledState = extractDesktopActionState(res);
          showDesktopActionStatus(
            (cancelledState && formatDesktopActionOutcome(cancelledState)) || fallback
          );
        })
        .catch(() => {
          if (
            !mountedRef.current ||
            desktopActionRunSeqRef.current !== active.runId ||
            !stateRef.current.visible
          ) {
            return;
          }
          showDesktopActionStatus(fallback);
        });
    },
    [showDesktopActionStatus]
  );
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pressRef.current += 1;
      cancelCaretDelivery();
      selectionEditRef.current?.abort();
      selectionEditRef.current = null;
      const pendingTurnId = desktopActionTurnIdRef.current?.turnId;
      desktopActionTurnIdRef.current = null;
      const active = inFlightDesktopActionRef.current;
      if (active) {
        active.cancelled = true;
        active.abortController.abort("window_unmounted");
        active.cleanup?.();
        inFlightDesktopActionRef.current = null;
      }
      cancelDesktopActionTurnId(pendingTurnId);
      if (active?.turnId && active.turnId !== pendingTurnId) {
        cancelDesktopActionTurnId(active.turnId);
      }
    };
  }, [cancelCaretDelivery]);
  // A new function every render; read through a ref so callbacks stay stable.
  const sendRef = useRef(chat.send);
  sendRef.current = chat.send;
  const readAloud = useReadAloud(i18n.language);
  const { stop: stopReading } = readAloud;

  // A fork's list leaves out the history it copied (the chip opens it).
  const shown = useMemo(() => shownMessages(messages, forkOrigin), [forkOrigin, messages]);
  // The card the turn waits on: above the pill when it arrives while compact.
  const interactions = useAgentInteractionStore((store) => store.entries);
  const approvals = useConnectorApprovalStore((store) => store.entries);
  const skillApprovals = useSkillApprovalStore((store) => store.entries);
  const noteApprovals = useNoteApprovalStore((store) => store.entries);
  const pendingCards = useMemo(
    () => findPendingCards(shown, interactions, approvals, { skillApprovals, noteApprovals }),
    [approvals, interactions, noteApprovals, shown, skillApprovals]
  );
  const pendingCard = pendingCards[0] ?? null;
  // What the composer answers: a restored question too, though nothing waits on it.
  const answerableCard = useMemo(
    () =>
      findPendingCard(shown, interactions, approvals, {
        includeRestored: true,
        skillApprovals,
        noteApprovals,
      }),
    [approvals, interactions, noteApprovals, shown, skillApprovals]
  );
  // A card waiting on the user or sending carries the turn: the pill reads as
  // at rest. Stop stays only beside a card with no dismiss control of its own
  // (a question, key or settings card); any other card ends the wait itself.
  const cardSending = useMemo(
    () =>
      shown.some(
        (message) =>
          message.isStreaming &&
          message.toolCalls?.some(
            (call) =>
              (message.turn?.startedAt == null ||
                call.startedAt == null ||
                call.startedAt >= message.turn.startedAt) &&
              approvals[approvalKey(message.id, call.id)]?.state === "committing"
          )
      ),
    [approvals, shown]
  );
  const cardHolds = pendingCard !== null || cardSending;
  const offersStop =
    !cardSending &&
    (pendingCard === null ||
      (pendingCard.interaction !== null && CARDS_WITHOUT_DISMISS.has(pendingCard.interaction)));
  // Read when a spoken command arrives, so it can be kept from answering.
  const pendingCardRef = useRef(pendingCard);
  pendingCardRef.current = pendingCard;
  // The card a take answers while the turn waits on it, and the take that answers it.
  const replyCard = voiceReplyCard(pendingCards, approvals);
  const replyCardRef = useRef(replyCard);
  replyCardRef.current = replyCard;
  const replyTakeRef = useRef<ReplyTake | null>(null);
  const cardFrameRef = useRef<HTMLDivElement>(null);
  const [cardHeight, setCardHeight] = useState(0);
  const standalone = state.layout === "standalone";
  // Measured before paint, so the window is sized for the card it opens to.
  useLayoutEffect(() => {
    const frame = cardFrameRef.current;
    if (!standalone || !frame) return;
    const measure = () => setCardHeight(Math.ceil(frame.getBoundingClientRect().height));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [standalone]);

  // A click in the modal or on a standalone card after a spoken request may be
  // into a card's field.
  const cardShown = state.visible && (state.layout === "modal" || standalone);
  const [cardClicked, setCardClicked] = useState(false);
  useEffect(() => {
    if (!cardShown) setCardClicked(false);
  }, [cardShown]);
  // A move the window makes by itself (the timed open, a card from the
  // keyboard layouts) keeps the keyboard only if the window has it, so it
  // never takes it from the app the user went to. The user pointing at the
  // window, the window getting focus, a press of the hotkey or a new spoken
  // command ends that.
  const [movedAway, setMovedAway] = useState(false);
  const moveOnItsOwn = useCallback(
    (action: AgentWindowAction) => {
      setMovedAway(!document.hasFocus());
      dispatch(action);
    },
    [dispatch]
  );
  useEffect(() => {
    const onFocus = () => setMovedAway(false);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  // Who has the keyboard is decided here: the window (asked of main, never
  // after a move made while the user was away), and in it the composer, unless
  // a key card is shown and no message is being written (the key field takes
  // it then). The composer's own focus doesn't follow movedAway, so a user who
  // comes back and clicks a card's field keeps it. A card places the caret
  // inside itself (InteractionCard's useCardFocus).
  const keyboardWanted =
    state.layout !== "pill" &&
    (state.input === "keyboard" ||
      ((state.layout === "modal" || standalone) && (cardClicked || awaitsTypedAnswer(messages))));
  const surfaceFocus = keyboardWanted && !movedAway;

  // A card that arrives while compact shows above the pill if it asks
  // something; an answer card waits behind the pill instead (or, from the
  // typing layout, opens in the modal). Once it is answered the window goes
  // back to how it was. A card the user minimized stays behind the pill.
  const shownCardsRef = useRef(new Set<string>());
  const [draftHeldCard, setDraftHeldCard] = useState<string | null>(null);
  useEffect(() => {
    if (!state.draft.trim()) setDraftHeldCard(null);
  }, [state.draft]);
  useEffect(() => {
    if (!pendingCard) {
      if (standalone) dispatch({ type: "cardSettled" });
      return;
    }
    const asks = pendingCard.interaction !== null;
    const fresh = !shownCardsRef.current.has(pendingCard.id);
    shownCardsRef.current.add(pendingCard.id);
    if (!fresh && !(standalone && !asks)) return;
    // A question that arrives while a message is being written isn't answered
    // from the composer until it is emptied: Enter would send the message as the answer.
    if (fresh && pendingCard.interaction === "questions" && stateRef.current.draft.trim()) {
      setDraftHeldCard(pendingCard.key);
    }
    // In the modal the card shows where it is: the window doesn't move.
    const moves = stateRef.current.input === "keyboard" && stateRef.current.layout !== "modal";
    if (moves) moveOnItsOwn({ type: "showCard", asks });
    else dispatch({ type: "showCard", asks });
  }, [dispatch, moveOnItsOwn, pendingCard, standalone]);

  // A reply opens the modal once it has something to show: text, an error, or
  // a step that is doing more than asking the user (D2). A spoken request that
  // asks first keeps its card above the pill, a connector's step that asks to
  // connect included; such a step reports its card just after it starts, so a
  // step gets a moment before it counts. Once per reply: the user opening the
  // modal counts too, so a reply never reopens a modal the user minimized. An
  // answer that may still be typed at the caret stays in the pill until its
  // turn ends; a card waiting on the user means it won't be typed, so the
  // delivery is cancelled and the expand runs again (cardWaits).
  const latest = messages.at(-1);
  const replyId = latest?.role === "assistant" ? latest.id : null;
  const replyShows = replyId !== null && Boolean(latest?.content || latest?.error);
  const replyWorks =
    replyId !== null &&
    Boolean(
      latest?.toolCalls?.some(
        (call) => !INTERACTION_TOOL_NAMES.has(call.name) && call.interaction?.state !== "pending"
      )
    );
  const expandedRepliesRef = useRef(new Set<string>());
  const cardWaits = pendingCard !== null;
  useEffect(() => {
    if (cardWaits) cancelCaretDelivery();
  }, [cancelCaretDelivery, cardWaits]);
  useEffect(() => {
    if (replyId === null || expandedRepliesRef.current.has(replyId)) return;
    if (!replyShows && !replyWorks) return;
    if (chatBusy && caretDeliveryRef.current) return;
    const expand = () => {
      expandedRepliesRef.current.add(replyId);
      if (stateRef.current.layout !== "modal") dispatch({ type: "expand" });
    };
    if (replyShows) {
      expand();
      return;
    }
    const timer = setTimeout(expand, STEP_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [cardWaits, chatBusy, dispatch, replyId, replyShows, replyWorks]);
  useEffect(() => {
    if (state.layout === "modal" && replyId !== null) expandedRepliesRef.current.add(replyId);
  }, [replyId, state.layout]);

  // The press that opened the window owns it until the user does something
  // else: Esc on its take then closes the window again.
  const openedByTakeRef = useRef(false);
  // Pending captures from the press (another app's selection, a screenshot).
  const pressCaptureRef = useRef<Promise<unknown> | null>(null);
  const pressRef = useRef(0);
  // Takes are numbered as they start; every take up to droppedTakeRef was
  // dropped (closed, dismissed, another chat opened) and is never sent, even
  // when a new take starts while its transcript waits on the press capture.
  const takeRef = useRef(0);
  const droppedTakeRef = useRef(0);

  // Read when a request arrives; set at once on a send, before the next render.
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const refuseIfRestricted = useCallback(() => {
    const reason = resolveAgentAccessRefusal({ agentAllowed, policyResolved });
    if (!reason) return false;
    setRefusal(reason);
    dispatch({ type: "show", layout: "modal", input: "keyboard" });
    return true;
  }, [agentAllowed, dispatch, policyResolved]);

  const submit = useCallback(
    (text: string, typed: boolean, extras?: RequestExtras) => {
      if (refuseIfRestricted()) return;
      cancelCaretDelivery();
      pressRef.current += 1;
      pressCaptureRef.current = null;
      const current = stateRef.current;
      const selectedContext = extras ? extras.selectedContext : current.selectedContext;
      const attachment = extras ? extras.attachment : current.attachment;
      // A wake-word command can arrive while a reply runs; it waits rather
      // than being lost or cutting the reply off. A question waiting
      // meanwhile is answered on its card, never with the command, as with
      // a message written before the question came.
      if (busyRef.current) {
        const waiting = pendingCardRef.current;
        if (waiting?.interaction === "questions") setDraftHeldCard(waiting.key);
        dispatch({
          type: "held",
          text,
          context: selectedContext ?? null,
          attachment: attachment ?? null,
        });
        return;
      }
      busyRef.current = true;
      // Main points this request's Slack posts at the latest press's window.
      if (!extras?.continues) window.electronAPI?.agentWindowRequestStarted?.();
      stopReading();
      openedByTakeRef.current = false;
      const press = pressRef.current;
      const restoreUnsent = () => {
        if (press !== pressRef.current) return;
        cancelCaretDelivery();
        busyRef.current = false;
        const latest = stateRef.current;
        if (latest.draft === (typed ? "" : current.draft)) {
          dispatch({
            type: "held",
            text,
            context: latest.selectedContext ?? selectedContext ?? null,
            attachment: latest.attachment ?? attachment ?? null,
          });
        }
        dispatch({ type: "notice", notice: "chat.sendNotStarted" });
      };
      const caretSessionId = extras?.caretSessionId;
      caretDeliveryRef.current = caretSessionId ?? null;
      // An answer that only read is typed into the field the take was spoken
      // over; one that asked or acted, or that a newer take overtook, stays here.
      const deliverToCaret = async ({
        assistantId,
        content,
        onlyRead,
      }: {
        assistantId: string;
        content: string;
        onlyRead: boolean;
      }): Promise<void> => {
        if (!caretSessionId || caretDeliveryRef.current !== caretSessionId) return;
        if (!onlyRead || press !== pressRef.current) {
          cancelCaretDelivery();
          return;
        }
        const result = await window.electronAPI
          ?.pasteAtCapturedTarget?.(caretSessionId, markdownToPlainText(content) || content)
          .catch(() => null);
        if (caretDeliveryRef.current !== caretSessionId) return;
        caretDeliveryRef.current = null;
        if (result?.success && press === pressRef.current) {
          // Typed where it was asked for: the hidden window never expands it.
          expandedRepliesRef.current.add(assistantId);
          hideKeepingChatRef.current();
        }
      };
      void (async () => {
        dispatch({
          type: "submitted",
          typed,
          draft: current.draft,
          selectedContext: current.selectedContext,
          attachment: current.attachment,
        });
        return sendRef.current(text, {
          ...(selectedContext ? { selectedContext } : {}),
          ...(attachment ? { attachment } : {}),
          ...(caretSessionId ? { plainTextResponse: true, onComplete: deliverToCaret } : {}),
        });
      })().then((sent) => {
        if (!sent) restoreUnsent();
      }, restoreUnsent);
    },
    [cancelCaretDelivery, dispatch, refuseIfRestricted, stopReading]
  );

  const runDesktopAction = useCallback(
    async (pendingTake: PendingDesktopActionTake | null, utterance: string): Promise<void> => {
      const turnId = pendingTake?.turnId ?? null;
      const snapshot = pendingTake?.snapshot ?? null;
      if (refuseIfRestricted()) {
        cancelDesktopActionTurnId(turnId);
        return;
      }
      const trimmed = utterance.trim();
      if (!trimmed) {
        cancelDesktopActionTurnId(turnId);
        dispatch({ type: "notice", notice: "agentWindow.notices.nothingHeard" });
        return;
      }
      if (pendingTake?.terminalState) {
        const formatted = formatDesktopActionOutcome(pendingTake.terminalState);
        if (formatted) showDesktopActionStatus(formatted);
        return;
      }
      const currentSettings = getSettings();
      const currentPolicy = usePolicyStore.getState();
      if (!snapshot || isDesktopActionPolicyRevoked(snapshot, currentPolicy, currentSettings)) {
        cancelDesktopActionTurnId(turnId);
        showDesktopActionStatus(
          formatDesktopActionOutcome(
            buildFallbackDesktopActionState(
              turnId,
              snapshot ? "policy_revoked" : "settings_changed"
            )
          )
        );
        return;
      }
      if (!matchesDesktopActionSnapshot(snapshot, currentSettings)) {
        cancelDesktopActionTurnId(turnId);
        showDesktopActionStatus(
          formatDesktopActionOutcome(buildFallbackDesktopActionState(turnId, "settings_changed"))
        );
        return;
      }
      const api = window.electronAPI;
      const missingPlannerIpc =
        snapshot.planner === "ompk-restricted" && !api?.desktopActionPlanOmpk;
      if (
        !turnId ||
        !api?.desktopActionBeginPlanning ||
        !api?.desktopActionPropose ||
        missingPlannerIpc
      ) {
        cancelDesktopActionTurnId(turnId);
        showDesktopActionStatus(
          formatDesktopActionOutcome(
            buildFallbackDesktopActionState(
              turnId,
              turnId ? "ipc_unavailable" : "turn_unavailable"
            )
          )
        );
        return;
      }

      if (inFlightDesktopActionRef.current) {
        const previous = inFlightDesktopActionRef.current;
        previous.cancelled = true;
        previous.abortController.abort("superseded");
        previous.cleanup?.();
        inFlightDesktopActionRef.current = null;
        if (previous.turnId !== turnId) cancelDesktopActionTurnId(previous.turnId);
      }

      const run: InFlightDesktopAction = {
        runId: ++desktopActionRunSeqRef.current,
        turnId,
        abortController: new AbortController(),
        cancelled: false,
        settled: false,
        cleanup: null,
      };
      inFlightDesktopActionRef.current = run;

      const finishRun = () => {
        if (inFlightDesktopActionRef.current === run) {
          inFlightDesktopActionRef.current = null;
          busyRef.current = chatBusyRef.current || Boolean(selectionEditRef.current);
          if (mountedRef.current) {
            setRunningDesktopAction(false);
            setDesktopActionEscapable(false);
          }
        }
      };

      const isCurrentRun = () =>
        mountedRef.current &&
        !run.cancelled &&
        !run.settled &&
        !run.abortController.signal.aborted &&
        inFlightDesktopActionRef.current === run;

      const unsubscribeState = api.onDesktopActionState?.((rawState) => {
        if (!mountedRef.current || run.cancelled || run.settled) return;
        if (inFlightDesktopActionRef.current !== run) return;
        const parsed = toDesktopActionPublicState(rawState);
        if (!parsed || parsed.turnId !== run.turnId) return;
        if (TERMINAL_DESKTOP_ACTION_STATES.has(parsed.state)) {
          run.settled = true;
          run.abortController.abort("terminal_state");
          run.cleanup?.();
          finishRun();
          const formatted = formatDesktopActionOutcome(parsed);
          if (formatted) showDesktopActionStatus(formatted);
          return;
        }
        const liveNotice = formatDesktopActionOutcome(parsed);
        if (liveNotice) showDesktopActionStatus(liveNotice);
      });

      const unsubscribePolicy = usePolicyStore.subscribe((nextPolicy) => {
        if (!isCurrentRun()) return;
        const nextAllowed = isAgentAllowed(nextPolicy);
        const nextResolved =
          nextPolicy.status === "idle" ||
          nextPolicy.status === "managed" ||
          nextPolicy.status === "unmanaged";
        const refusalReason = resolveAgentAccessRefusal({
          agentAllowed: nextAllowed,
          policyResolved: nextResolved,
        });
        if (refusalReason) {
          run.cancelled = true;
          run.abortController.abort("policy_revoked");
          run.cleanup?.();
          finishRun();
          cancelDesktopActionTurnId(run.turnId);
          setRefusal(refusalReason);
          dispatch({ type: "show", layout: "modal", input: "keyboard" });
          return;
        }
        if (isDesktopActionPolicyRevoked(snapshot, nextPolicy, getSettings())) {
          run.cancelled = true;
          run.abortController.abort("policy_revoked");
          run.cleanup?.();
          finishRun();
          cancelDesktopActionTurnId(run.turnId);
          showDesktopActionStatus(
            formatDesktopActionOutcome(
              buildFallbackDesktopActionState(run.turnId, "policy_revoked")
            )
          );
        }
      });

      let cleaned = false;
      run.cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        unsubscribeState?.();
        unsubscribePolicy?.();
      };

      const resolveTerminalOutcome = async (
        response: unknown,
        fallbackCode: string,
        actionId: string | null = null
      ): Promise<string | null> => {
        const directState = extractDesktopActionState(response);
        if (directState) {
          const formatted = formatDesktopActionOutcome(directState);
          if (formatted) return formatted;
        }
        const latestRes = await api.desktopActionGetState?.().catch(() => null);
        if (!isCurrentRun()) return null;
        const latestState = extractDesktopActionState(latestRes);
        if (latestState && latestState.turnId === run.turnId) {
          const formatted = formatDesktopActionOutcome(latestState);
          if (formatted) return formatted;
        }
        return formatDesktopActionOutcome(
          buildFallbackDesktopActionState(run.turnId, fallbackCode, actionId)
        );
      };

      stopReading();
      openedByTakeRef.current = false;
      busyRef.current = true;
      setRunningDesktopAction(true);
      setDesktopActionEscapable(true);
      showDesktopActionStatus(null);

      try {
        const beginRes = await api.desktopActionBeginPlanning({ turnId: run.turnId });
        if (!isCurrentRun()) return;
        if (refuseIfRestricted()) {
          run.cancelled = true;
          run.abortController.abort("policy_revoked");
          cancelDesktopActionTurnId(run.turnId);
          return;
        }
        if (!beginRes?.ok) {
          const outcome = await resolveTerminalOutcome(
            beginRes,
            beginRes?.code || "planning_failed"
          );
          if (!isCurrentRun()) return;
          cancelDesktopActionTurnId(run.turnId);
          if (outcome) showDesktopActionStatus(outcome);
          return;
        }

        const planRes =
          snapshot.planner === "ompk-restricted"
            ? await api.desktopActionPlanOmpk!({
                turnId: run.turnId,
                utterance: trimmed,
                model: snapshot.ompkModel || undefined,
              })
            : await planConfiguredDesktopAction(trimmed, run.abortController.signal);
        if (!isCurrentRun()) return;
        if (refuseIfRestricted()) {
          run.cancelled = true;
          run.abortController.abort("policy_revoked");
          cancelDesktopActionTurnId(run.turnId);
          return;
        }
        const postPlanSettings = getSettings();
        const postPlanPolicy = usePolicyStore.getState();
        if (isDesktopActionPolicyRevoked(snapshot, postPlanPolicy, postPlanSettings)) {
          run.cancelled = true;
          run.abortController.abort("policy_revoked");
          cancelDesktopActionTurnId(run.turnId);
          showDesktopActionStatus(
            formatDesktopActionOutcome(
              buildFallbackDesktopActionState(run.turnId, "policy_revoked")
            )
          );
          return;
        }
        if (!matchesDesktopActionSnapshot(snapshot, postPlanSettings)) {
          run.cancelled = true;
          run.abortController.abort("settings_changed");
          cancelDesktopActionTurnId(run.turnId);
          showDesktopActionStatus(
            formatDesktopActionOutcome(
              buildFallbackDesktopActionState(run.turnId, "settings_changed")
            )
          );
          return;
        }

        if (!planRes?.ok) {
          const rawCode = planRes && "code" in planRes ? planRes.code : undefined;
          const outcome = await resolveTerminalOutcome(
            planRes,
            (typeof rawCode === "string" && rawCode) || "planning_failed"
          );
          if (!isCurrentRun()) return;
          cancelDesktopActionTurnId(run.turnId);
          if (outcome) showDesktopActionStatus(outcome);
          return;
        }

        if (planRes.proposal == null) {
          const rawMsg = "message" in planRes ? planRes.message : undefined;
          const clarification = typeof rawMsg === "string" ? rawMsg.trim() : "";
          if (clarification) {
            cancelDesktopActionTurnId(run.turnId);
            showDesktopActionStatus(clarification);
            return;
          }
          const outcome = await resolveTerminalOutcome(planRes, "invalid_planner_response");
          if (!isCurrentRun()) return;
          cancelDesktopActionTurnId(run.turnId);
          if (outcome) showDesktopActionStatus(outcome);
          return;
        }

        const rawProposals = Array.isArray((planRes as unknown as { proposals?: unknown[] }).proposals)
          ? (planRes as unknown as { proposals: unknown[] }).proposals
          : [planRes.proposal];
        const validatedProposal = validateSingleProposalBuffer(rawProposals);
        if (!validatedProposal.ok || !validatedProposal.intent) {
          const outcome = await resolveTerminalOutcome(planRes, "invalid_planner_response");
          if (!isCurrentRun()) return;
          cancelDesktopActionTurnId(run.turnId);
          if (outcome) showDesktopActionStatus(outcome);
          return;
        }

        const proposeRes = await api.desktopActionPropose({
          turnId: run.turnId,
          intent: validatedProposal.intent,
        });
        if (!isCurrentRun()) return;
        if (refuseIfRestricted()) {
          run.cancelled = true;
          run.abortController.abort("policy_revoked");
          cancelDesktopActionTurnId(run.turnId);
          return;
        }
        const proposedState = extractDesktopActionState(proposeRes);
        if (!proposeRes?.ok || !proposedState) {
          const outcome = await resolveTerminalOutcome(
            proposeRes,
            proposeRes?.code || proposedState?.code || "propose_failed",
            proposedState?.actionId ?? null
          );
          if (!isCurrentRun()) return;
          if (!proposedState) cancelDesktopActionTurnId(run.turnId);
          if (outcome) showDesktopActionStatus(outcome);
          return;
        }

        if (proposedState.state === "waiting-for-user" && proposedState.actionId) {
          if (!api.desktopActionRequestApproval) {
            cancelDesktopActionTurnId(run.turnId);
            showDesktopActionStatus(
              formatDesktopActionOutcome(
                buildFallbackDesktopActionState(
                  run.turnId,
                  "dialog_unavailable",
                  proposedState.actionId
                )
              )
            );
            return;
          }
          setDesktopActionEscapable(false);
          const waitingNotice = formatDesktopActionOutcome(proposedState);
          if (waitingNotice) showDesktopActionStatus(waitingNotice);

          const approvalRes = await api.desktopActionRequestApproval({
            turnId: run.turnId,
            actionId: proposedState.actionId,
          });
          if (!isCurrentRun()) return;
          if (refuseIfRestricted()) {
            run.cancelled = true;
            run.abortController.abort("policy_revoked");
            cancelDesktopActionTurnId(run.turnId);
            return;
          }
          const approvalState = extractDesktopActionState(approvalRes);
          if (approvalState) {
            const formatted = formatDesktopActionOutcome(approvalState);
            if (formatted) {
              showDesktopActionStatus(formatted);
              return;
            }
          }
          const outcome = await resolveTerminalOutcome(
            approvalRes,
            approvalRes?.code || "approval_failed",
            proposedState.actionId
          );
          if (!isCurrentRun()) return;
          if (!approvalState) cancelDesktopActionTurnId(run.turnId);
          if (outcome) showDesktopActionStatus(outcome);
          return;
        }

        const formatted = formatDesktopActionOutcome(proposedState);
        showDesktopActionStatus(
          formatted ||
            formatDesktopActionOutcome(
              buildFallbackDesktopActionState(
                run.turnId,
                proposedState.code || proposeRes.code || "failed",
                proposedState.actionId
              )
            )
        );
      } catch {
        if (!isCurrentRun()) return;
        const outcome = await resolveTerminalOutcome(null, "planning_failed");
        if (!isCurrentRun()) return;
        cancelDesktopActionTurnId(run.turnId);
        if (outcome) showDesktopActionStatus(outcome);
      } finally {
        run.cleanup?.();
        finishRun();
      }
    },
    [dispatch, refuseIfRestricted, showDesktopActionStatus, stopReading]
  );

  const handleTranscript = useCallback(
    async (text: string, intent: AgentVoiceIntent) => {
      // One take at a time: a transcript is the latest take's.
      const take = takeRef.current;
      const wasDesktopActionTake = desktopActionTakeNumbersRef.current.has(take);
      const pendingDesktopAction =
        desktopActionTurnIdRef.current?.take === take ? desktopActionTurnIdRef.current : null;
      if (pendingDesktopAction) {
        desktopActionTurnIdRef.current = null;
        setDesktopActionTakePending(false);
      }
      const dropped = () => take <= droppedTakeRef.current;
      if (dropped()) {
        cancelDesktopActionTurnId(pendingDesktopAction?.turnId);
        return;
      }
      if (intent === "draft") {
        cancelDesktopActionTurnId(pendingDesktopAction?.turnId);
        dispatch({ type: "appendDraft", text });
        return;
      }
      if (pendingDesktopAction) {
        await runDesktopAction(pendingDesktopAction, text);
        return;
      }
      if (wasDesktopActionTake) {
        return;
      }
      const pending = pressCaptureRef.current;
      pressCaptureRef.current = null;
      const press = pressRef.current;
      if (pending) await Promise.race([pending, delay(PRESS_CAPTURE_WAIT_MS)]);
      if (dropped() || take !== takeRef.current || press !== pressRef.current) return;
      pressRef.current += 1;
      const target = editTargetRef.current;
      editTargetRef.current = null;
      const caret = caretRef.current?.press === press ? caretRef.current : null;
      caretRef.current = null;
      const replyTake = replyTakeRef.current;
      if (!target && replyTake) {
        const card = replyCardRef.current?.id === replyTake.cardId ? replyCardRef.current : null;
        // The card moved to another question while the user spoke: the words
        // were for the one before, so the question it shows is asked again.
        if (
          card?.interaction === "questions" &&
          useAgentInteractionStore.getState().entries[card.key]?.step !== replyTake.step
        ) {
          dispatch({ type: "notice", notice: "agentWindow.notices.answerAgain" });
          return;
        }
        // A card minimized meanwhile is never answered unseen.
        const { visible, layout } = stateRef.current;
        const onScreen = visible && (layout === "modal" || layout === "standalone");
        if (card && onScreen && replyToCard(card, text, replyTake)) return;
        // Not a clear answer, its card is gone or prepared again, or the user
        // answered on the card meanwhile: the words wait in the composer, which
        // a card above the pill has none of, so the modal opens to show it.
        dispatch({ type: "held", text, context: null, attachment: null });
        if (visible && layout === "standalone") dispatch({ type: "expand" });
        return;
      }
      const extras = {
        selectedContext: stateRef.current.selectedContext,
        attachment: stateRef.current.attachment,
      };
      // As with the wake word, another app's selection goes to the chat while
      // the Voice Assistant can't edit it.
      if (
        !target ||
        (target.kind === "external" &&
          (extras.selectedContext?.text !== target.text ||
            !resolveDictationAgentInference(getSettings(), {
              isCloudAgent: isCloudDictationAgentMode(),
            }).reachable))
      ) {
        submit(text, false, caret ? { ...extras, caretSessionId: caret.sessionId } : extras);
        return;
      }
      const controller = new AbortController();
      const cancelReplacement = () => {
        if (target.kind === "external")
          void window.electronAPI?.cancelSelectionEdit?.(target.sessionId).catch(() => {});
      };
      controller.signal.addEventListener("abort", cancelReplacement, { once: true });
      selectionEditRef.current?.abort();
      selectionEditRef.current = controller;
      busyRef.current = true;
      setEditingSelection(true);
      const current = () => !controller.signal.aborted && !dropped();
      try {
        const replacement = await editSelectedText(text, target.text, {
          attachment: extras.attachment,
          appCategory: target.appCategory,
          signal: controller.signal,
        });
        if (!current()) return;
        if (replacement === null) {
          busyRef.current = chatBusyRef.current || Boolean(inFlightDesktopActionRef.current);
          submit(text, false, {
            ...extras,
            selectedContext: extras.selectedContext ?? { text: target.text, sourceMessageId: "" },
          });
          return;
        }
        if (target.kind === "approval") {
          const entry = useConnectorApprovalStore.getState().entries[target.key];
          const value =
            entry?.draft.fields?.[target.field] ??
            (target.field === "body" ? entry?.draft.body : undefined);
          if (
            !entry ||
            entry.actionId !== target.actionId ||
            entry.reconnect ||
            (entry.state !== "pending" && !entry.awaitingRetry) ||
            value !== target.draftValue
          ) {
            dispatch({ type: "notice", notice: "hooks.audioRecording.selectionEditing.changed" });
            return;
          }
          const edited =
            target.value.slice(0, target.start) + replacement + target.value.slice(target.end);
          updateApprovalDraft(
            target.key,
            entry.draft.fields ? { fields: { [target.field]: edited } } : { body: edited }
          );
        } else {
          const result = await window.electronAPI?.replaceSelectedText?.(
            target.sessionId,
            replacement,
            {
              restoreClipboard: true,
              allowClipboardFallback: false,
            }
          );
          if (!current()) return;
          if (!result?.success) {
            dispatch({ type: "held", text: replacement, context: null, attachment: null });
            dispatch({
              type: "notice",
              notice: "hooks.audioRecording.selectionEditing.notAppliedTitle",
            });
            return;
          }
        }
        dispatch({ type: "setContext", context: null });
        dispatch({ type: "setAttachment", attachment: null });
      } catch {
        if (current()) {
          // The request waits in the composer, so a failed edit loses nothing.
          dispatch({
            type: "held",
            text,
            context: extras.selectedContext,
            attachment: extras.attachment,
          });
          dispatch({
            type: "notice",
            notice: "hooks.audioRecording.selectionEditing.reasoningFailed",
          });
        }
      } finally {
        controller.signal.removeEventListener("abort", cancelReplacement);
        if (selectionEditRef.current === controller) {
          selectionEditRef.current = null;
          busyRef.current = chatBusyRef.current || Boolean(inFlightDesktopActionRef.current);
          setEditingSelection(false);
        }
      }
    },
    [dispatch, runDesktopAction, submit]
  );

  const voiceErrorDetail = useRef("");
  const voice = useAgentVoice({
    onTranscript: (text, intent) => void handleTranscript(text, intent),
    onEmpty: () => {
      cancelPendingDesktopActionTake();
      dispatch({ type: "notice", notice: "agentWindow.notices.nothingHeard" });
    },
    onError: (message) => {
      cancelPendingDesktopActionTake();
      voiceErrorDetail.current = message;
      dispatch({ type: "notice", notice: "agentWindow.notices.transcriptionFailed" });
    },
    onMicError: (message) => {
      cancelPendingDesktopActionTake();
      voiceErrorDetail.current = message;
      dispatch({ type: "notice", notice: "agentWindow.notices.micUnavailable" });
    },
  });
  const listening = voice.status === "recording" || voice.opening;
  const transcribing = voice.status === "transcribing";
  // While a turn runs, Mic only answers the card it waits on.
  const micBlocked =
    (busy && (!replyCard || editingSelection)) || runningDesktopAction || transcribing;

  const voiceStatusRef = useRef(voice.status);
  voiceStatusRef.current = voice.status;

  const needsDesktopActionCancelHotkey =
    (transcribing && desktopActionTakePending) || desktopActionEscapable;
  useEffect(() => {
    if (!needsDesktopActionCancelHotkey) return undefined;
    void window.electronAPI?.registerCancelHotkey?.("Escape");
    return () => {
      if (voiceStatusRef.current !== "recording") {
        void window.electronAPI?.unregisterCancelHotkey?.();
      }
    };
  }, [needsDesktopActionCancelHotkey]);

  useEffect(() => {
    // A notice waits for the turn to end, except one about a take, which a
    // take answering the waiting card raises while the turn still runs.
    const waitsForTurn = busy && !TAKE_NOTICES.has(state.notice ?? "");
    if ((!state.notice && !desktopActionStatus) || listening || transcribing || waitsForTurn) return;
    const timer = setTimeout(() => {
      if (stateRef.current.notice) dispatch({ type: "notice", notice: null });
      setDesktopActionStatus(null);
    }, NOTICE_MS);
    return () => clearTimeout(timer);
  }, [busy, desktopActionStatus, dispatch, listening, state.notice, transcribing]);

  const nudge = useAnswerNudge({
    pendingKey: pendingCard?.id ?? null,
    compact: state.layout !== "modal",
    visible: state.visible,
    paused: listening || transcribing,
    onOpen: () => moveOnItsOwn({ type: "expand" }),
  });
  const { cancel: cancelNudge } = nudge;

  const surface = useAgentSurface({
    visible: state.visible,
    layout: state.layout,
    focus: surfaceFocus,
    ...(standalone ? { contentHeight: cardHeight } : {}),
    // Only the pill that reads "Waiting for answer", or a notice, needs the wider window.
    wide:
      state.layout === "pill" &&
      (state.notice !== null ||
        desktopActionStatus !== null ||
        (pendingCard !== null && !listening && !transcribing)),
  });

  // Another app's selection and a screenshot, read at the press, ride with
  // the request it starts.
  const capturePressContext = useCallback(
    (external: boolean, card: SelectionEditTarget | null) => {
      const press = ++pressRef.current;
      const isCurrent = () => press === pressRef.current;
      editTargetRef.current = card;
      cancelCaretDelivery();
      if (external) dispatch({ type: "setContext", context: null });
      dispatch({ type: "setAttachment", attachment: null });
      const selection = Promise.resolve(
        external
          ? window.electronAPI?.captureSelectedText?.({
              // Only an answer that can be pasted needs the writable-field probe.
              probeEditable: getSettings().autoPasteEnabled,
            })
          : null
      )
        .then(async (capture) => {
          if (isCurrent() && capture?.status === "selected") {
            const target: SelectionEditTarget = {
              kind: "external",
              sessionId: capture.sessionId,
              text: capture.text,
              appCategory: null,
            };
            editTargetRef.current = target;
            dispatch({
              type: "setContext",
              context: { text: capture.text, sourceMessageId: "", source: "external" },
            });
            if (getSettings().toneStyleEnabled) {
              const category = await window.electronAPI
                ?.captureDictationAppCategory?.()
                .catch(() => null);
              if (isCurrent()) target.appCategory = category ?? null;
            }
          } else if (capture?.status === "editable") {
            if (isCurrent()) caretRef.current = { press, sessionId: capture.sessionId };
            else void window.electronAPI?.cancelSelectionEdit?.(capture.sessionId).catch(() => {});
          } else if (
            isCurrent() &&
            capture &&
            getSelectionCaptureDisposition(capture) !== "standalone"
          ) {
            dispatch({
              type: "notice",
              notice:
                capture.status === "too_large"
                  ? "hooks.audioRecording.selectionEditing.tooLarge"
                  : "hooks.audioRecording.selectionEditing.unavailable",
            });
          }
        })
        .catch(() => {
          if (isCurrent())
            dispatch({
              type: "notice",
              notice: "hooks.audioRecording.selectionEditing.unavailable",
            });
        });
      const screenshot = captureRequestScreen().then((attachment) => {
        if (isCurrent() && attachment) dispatch({ type: "setAttachment", attachment });
      });
      pressCaptureRef.current = Promise.all([selection, screenshot]);
    },
    [cancelCaretDelivery, dispatch]
  );

  const startListening = useCallback(
    async ({
      external = false,
      desktopActionTurnId = null,
    }: {
      external?: boolean;
      desktopActionTurnId?: string | null;
    } = {}) => {
      if (refuseIfRestricted()) {
        cancelDesktopActionTurnId(desktopActionTurnId);
        return;
      }
      const card = external ? null : selectedApprovalField();
      // While a turn runs, a take only edits a selected draft field or answers the waiting card.
      const replyTo = busy && !card ? replyCard : null;
      if (
        (busy && !card && !replyTo) ||
        editingSelection ||
        runningDesktopAction ||
        voice.status !== "idle" ||
        voice.opening
      ) {
        cancelDesktopActionTurnId(desktopActionTurnId);
        return;
      }
      const pressSettings = getSettings();
      const desktopActionRoute = !replyTo && external && isLocalDesktopActionRoute(pressSettings);
      if (!desktopActionRoute && desktopActionTurnId) {
        cancelDesktopActionTurnId(desktopActionTurnId);
      }
      if (voice.streamingOnlyProvider) {
        // A realtime-only provider can't transcribe a take: type instead.
        if (desktopActionRoute) cancelDesktopActionTurnId(desktopActionTurnId);
        dispatch({ type: "useKeyboard", pending: replyTo !== null });
        return;
      }
      stopReading();
      cancelPendingDesktopActionTake();
      const take = takeRef.current + 1;
      // A reply to the card reads nothing from the press: no selection, field
      // or screen, and an earlier press's capture still running is dropped.
      // Answering is acting on the card, so its nudge is used up.
      if (replyTo) {
        pressRef.current += 1;
        editTargetRef.current = null;
        pressCaptureRef.current = null;
        cancelNudge();
      } else if (desktopActionRoute) {
        const snapshot = captureDesktopActionSnapshot(pressSettings, usePolicyStore.getState());
        pressRef.current += 1;
        pressCaptureRef.current = null;
        editTargetRef.current = null;
        cancelCaretDelivery();
        dispatch({ type: "setContext", context: null });
        dispatch({ type: "setAttachment", attachment: null });
        for (const priorTake of desktopActionTakeNumbersRef.current) {
          if (priorTake < take - 8) desktopActionTakeNumbersRef.current.delete(priorTake);
        }
        desktopActionTakeNumbersRef.current.add(take);
        desktopActionTurnIdRef.current = {
          take,
          turnId: desktopActionTurnId,
          snapshot,
          terminalState: null,
        };
        setDesktopActionTakePending(true);
      } else {
        capturePressContext(external, card);
      }
      takeRef.current = take;
      replyTakeRef.current = replyTo
        ? {
            cardId: replyTo.id,
            actionId: useConnectorApprovalStore.getState().entries[replyTo.key]?.actionId,
            step: useAgentInteractionStore.getState().entries[replyTo.key]?.step,
            input: questionInput(replyTo.key),
          }
        : null;
      dispatch({ type: "useVoice" });
      // The card a spoken yes would send shows while the user speaks.
      const { layout } = stateRef.current;
      if (replyTo && layout !== "modal" && layout !== "standalone") dispatch({ type: "expand" });
      const startResult = await voice.start();
      if (startResult !== "started") {
        if (desktopActionTurnIdRef.current?.take === take) {
          cancelPendingDesktopActionTake();
        }
        if (startResult === "refused") {
          dispatch({ type: "notice", notice: "agentWindow.notices.dictationActive" });
        }
      }
    },
    [
      busy,
      cancelNudge,
      cancelCaretDelivery,
      cancelPendingDesktopActionTake,
      capturePressContext,
      dispatch,
      editingSelection,
      refuseIfRestricted,
      replyCard,
      runningDesktopAction,
      stopReading,
      voice,
    ]
  );

  const { cancel: cancelTake } = voice;
  // The take belongs to the chat it was spoken in: opening another drops it.
  const dropTake = useCallback(() => {
    cancelCaretDelivery();
    cancelPendingDesktopActionTake();
    cancelDesktopAction(false);
    selectionEditRef.current?.abort();
    selectionEditRef.current = null;
    editTargetRef.current = null;
    setEditingSelection(false);
    busyRef.current = chatBusyRef.current;
    droppedTakeRef.current = takeRef.current;
    pressRef.current += 1;
    pressCaptureRef.current = null;
    dispatch({ type: "setAttachment", attachment: null });
    dispatch({ type: "setContext", context: null });
    cancelTake();
  }, [
    cancelCaretDelivery,
    cancelDesktopAction,
    cancelPendingDesktopActionTake,
    cancelTake,
    dispatch,
  ]);
  const stopRequest = useCallback(() => {
    // An answer stopped on its way to the caret stays in the pill.
    if (caretDeliveryRef.current && replyId) expandedRepliesRef.current.add(replyId);
    cancelCaretDelivery();
    if (inFlightDesktopActionRef.current) cancelDesktopAction(true);
    else if (selectionEditRef.current) dropTake();
    else cancelTurn();
  }, [cancelCaretDelivery, cancelDesktopAction, cancelTurn, dropTake, replyId]);
  useEffect(() => {
    const reset = (): void => {
      dropTake();
      stopReading();
      dispatch({ type: "setDraft", draft: "" });
    };
    // A take or draft begun on the agent's managed route never goes to another provider.
    const offRoute = subscribeInferenceRouteChange(reset, "dictationAgent");
    const offAuth = subscribeAuthBoundary(reset);
    return () => {
      offRoute();
      offAuth();
    };
  }, [dispatch, dropTake, stopReading]);
  // Bumped when the user opens another chat, so the list starts again at the
  // newest message instead of wherever the previous chat was scrolled.
  const [openedChat, setOpenedChat] = useState(0);

  const newChat = useCallback(() => {
    stopReading();
    dropTake();
    setOpenedChat((count) => count + 1);
    startNewChat();
  }, [dropTake, startNewChat, stopReading]);

  const { hide: hideSurface } = surface;
  hideKeepingChatRef.current = () => {
    void hideSurface();
    dispatch({ type: "hide" });
  };
  // A close starts a new chat (the old one stays in the list); Minimize keeps
  // the chat. It starts before the hide, so a command that reaches the window
  // meanwhile goes to the new chat, though the window still ends hidden.
  const close = useCallback(async () => {
    newChat();
    pressRef.current += 1;
    openedByTakeRef.current = false;
    setRefusal(null);
    await hideSurface();
    dispatch({ type: "hide" });
  }, [dispatch, hideSurface, newChat]);

  const handleHotkey = useCallback(
    ({
      external,
      desktopActionTurnId,
    }: {
      external: boolean;
      desktopActionTurnId?: string | null;
    }) => {
      const incomingTurnId =
        typeof desktopActionTurnId === "string" && desktopActionTurnId ? desktopActionTurnId : null;
      if (refuseIfRestricted()) {
        cancelDesktopActionTurnId(incomingTurnId);
        return;
      }
      setRefusal(null);
      // The second press sends what was said.
      if (listening) {
        if (voice.opening) {
          cancelPendingDesktopActionTake();
          cancelDesktopActionTurnId(incomingTurnId);
        }
        voice.stop("submit");
        return;
      }
      const current = stateRef.current;
      // A reply is running: show it, but don't listen over it, unless the take
      // answers the card it waits on or edits a selected draft field.
      if (
        busy &&
        (editingSelection ||
          runningDesktopAction ||
          (!replyCard && (external || !selectedApprovalField())))
      ) {
        cancelDesktopActionTurnId(incomingTurnId);
        if (!current.visible) {
          dispatch({
            type: "show",
            layout: runningDesktopAction ? "pill" : "modal",
            input: "voice",
          });
        }
        return;
      }
      // The last take is about to be sent; main showed the window for nothing.
      if (voice.status === "transcribing") {
        cancelDesktopActionTurnId(incomingTurnId);
        if (!current.visible) void window.electronAPI?.agentWindowHide?.();
        return;
      }
      if (!current.visible) {
        openedByTakeRef.current = true;
        dispatch({ type: "show", layout: "pill", input: "voice" });
      }
      void startListening({ external, desktopActionTurnId: incomingTurnId });
    },
    [
      busy,
      cancelPendingDesktopActionTake,
      dispatch,
      editingSelection,
      listening,
      refuseIfRestricted,
      replyCard,
      runningDesktopAction,
      startListening,
      voice,
    ]
  );

  const handleEscape = useCallback(() => {
    if (inFlightDesktopActionRef.current) {
      cancelDesktopAction(true);
      return;
    }
    if (selectionEditRef.current) {
      dropTake();
      return;
    }
    if (listening || transcribing) {
      dropTake();
      if (openedByTakeRef.current && stateRef.current.layout === "pill") void close();
      return;
    }
    if (busy) {
      stopRequest();
      return;
    }
    // Selected text (and the toolbar on it) goes first: a close starts a new chat.
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) {
      selection.removeAllRanges();
      return;
    }
    void close();
  }, [busy, cancelDesktopAction, close, dropTake, listening, stopRequest, transcribing]);

  // Main's messages, read through a ref so each listener is registered once.
  const handlersRef = useRef({
    hotkey: handleHotkey,
    escape: handleEscape,
    open: (_layout: AgentWindowLayout) => {},
    command: (_command: AgentWindowCommand) => {},
    dismiss: () => {},
  });
  handlersRef.current = {
    hotkey: handleHotkey,
    escape: handleEscape,
    open: (layout) => {
      if (refuseIfRestricted()) return;
      setRefusal(null);
      // Typing shows no take: what was said so far starts the draft, as Keyboard does.
      if (listening) {
        cancelPendingDesktopActionTake();
        voice.stop("draft");
      }
      openedByTakeRef.current = false;
      dispatch({ type: "show", layout, input: "keyboard" });
    },
    command: (command) => {
      // Spoken on a managed route this window has since left: it says so rather than answer.
      if (
        command.inferenceRoute !== undefined &&
        !isInferenceRouteCurrent(command.inferenceRoute, "dictationAgent", command.workspaceId)
      ) {
        if (!stateRef.current.visible) dispatch({ type: "show", layout: "pill", input: "voice" });
        dispatch({
          type: "notice",
          notice: "hooks.audioRecording.commandWorkspaceChanged.description",
        });
        return;
      }
      if (refuseIfRestricted()) return;
      setRefusal(null);
      if (!stateRef.current.visible) dispatch({ type: "show", layout: "pill", input: "voice" });
      submit(command.text, false, {
        selectedContext: command.selectedContext
          ? { text: command.selectedContext.text, sourceMessageId: "", source: "external" }
          : null,
        attachment: command.attachment,
      });
    },
    dismiss: () => {
      newChat();
      pressRef.current += 1;
      setRefusal(null);
      surface.forgetBounds();
      dispatch({ type: "hide" });
    },
  };

  useEffect(() => {
    const api = window.electronAPI;
    const disposers = [
      api?.onAgentWindowHotkey?.((payload) => {
        setMovedAway(false);
        handlersRef.current.hotkey(payload);
      }),
      api?.onAgentWindowOpen?.(({ layout }) => {
        setMovedAway(false);
        handlersRef.current.open(layout);
      }),
      api?.onAgentWindowCommand?.((command) => {
        setMovedAway(false);
        handlersRef.current.command(command);
      }),
      api?.onAgentWindowDismiss?.(() => handlersRef.current.dismiss()),
      api?.onCancelHotkeyPressed?.(() => handlersRef.current.escape()),
      api?.onDesktopActionState?.((rawState) => {
        const pending = desktopActionTurnIdRef.current;
        if (!pending?.turnId) return;
        const parsed = toDesktopActionPublicState(rawState);
        if (!parsed || parsed.turnId !== pending.turnId) return;
        if (TERMINAL_DESKTOP_ACTION_STATES.has(parsed.state)) {
          pending.terminalState = parsed;
        }
      }),
    ];
    // Registered first, so nothing main sends once it hears this is missed.
    api?.agentWindowReady?.();
    return () => disposers.forEach((dispose) => dispose?.());
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // An IME uses Esc to drop its composition.
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      handlersRef.current.escape();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // A file or link dropped on the window would navigate it away; only text
  // dropped into the composer is taken.
  useEffect(() => {
    const refuseDrop = (event: DragEvent) => {
      const textIntoComposer =
        event.target instanceof HTMLTextAreaElement && !event.dataTransfer?.types.includes("Files");
      if (!textIntoComposer) event.preventDefault();
    };
    document.addEventListener("dragover", refuseDrop);
    document.addEventListener("drop", refuseDrop);
    return () => {
      document.removeEventListener("dragover", refuseDrop);
      document.removeEventListener("drop", refuseDrop);
    };
  }, []);

  // Opening a chat (a fork, a switch, a new one) resets what the next request
  // carries: a fork made from selected text sends it with its first request.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  useEffect(() => {
    const pending = unsentForkContext(forkOrigin, messagesRef.current);
    dispatch({
      type: "setContext",
      context: pending ? { text: pending, sourceMessageId: "" } : null,
    });
  }, [conversationId, forkOrigin, dispatch]);

  const forkMessage = useCallback(
    async (messageId: string, selectedText?: string) => {
      const message = messagesRef.current.find((m) => m.id === messageId);
      if (!message) return;
      const forkId = await fork(message, selectedText, () => {
        stopReading();
        dropTake();
      });
      if (forkId === null) {
        dispatch({ type: "notice", notice: "chat.forkFailed" });
        return;
      }
      if (forkId === false) return;
      setOpenedChat((count) => count + 1);
    },
    [dispatch, dropTake, fork, stopReading]
  );

  const regenerate = useCallback(
    (message: Message) => {
      if (refuseIfRestricted()) return;
      stopReading();
      regenerateReply(message);
    },
    [refuseIfRestricted, regenerateReply, stopReading]
  );

  const followUp = useCallback(
    ({ messageId, text }: { messageId: string; text: string }) =>
      dispatch({ type: "setContext", context: { text, sourceMessageId: messageId } }),
    [dispatch]
  );

  const continueTurn = useCallback(() => {
    submit(t("agentMode.turn.continueMessage"), true, { continues: true });
  }, [submit, t]);

  const switchChat = useCallback(
    (id: number) => {
      // The chat already open: nothing to stop or drop.
      if (id === conversationId) return;
      void openChat(id, () => {
        stopReading();
        dropTake();
      }).then((opened) => {
        // False: another switch overtook this one and owns the list.
        if (opened === true) setOpenedChat((count) => count + 1);
        else if (opened === null) dispatch({ type: "notice", notice: "chat.openFailed" });
      });
    },
    [conversationId, dispatch, dropTake, openChat, stopReading]
  );

  const readAloudState = useMemo(
    () => ({
      available: readAloud.available,
      speakingId: readAloud.speakingId,
      toggle: readAloud.toggle,
    }),
    [readAloud.available, readAloud.speakingId, readAloud.toggle]
  );

  const handlePillAction = (button: AgentPillButton) => {
    switch (button) {
      case "expand":
        openedByTakeRef.current = false;
        nudge.cancel();
        dispatch({ type: "expand" });
        return;
      case "mic":
        void startListening();
        return;
      case "keyboard":
        // What was said so far becomes the start of the typed draft.
        if (listening) {
          cancelPendingDesktopActionTake();
          voice.stop("draft");
        }
        openedByTakeRef.current = false;
        nudge.cancel();
        // A waiting card opens in the modal, with the composer to answer it.
        dispatch({ type: "useKeyboard", pending: Boolean(pendingCard) });
        return;
      case "stop":
        stopRequest();
        return;
      case "close":
        void close();
    }
  };

  const answerStarted =
    latest?.role === "assistant" && Boolean(latest.content || latest.toolCalls?.length);
  // In the modal an answer card is on screen with its own Send, so the pill
  // waits only on an interaction card; outside it, the pill waits on any card.
  // Either way it reads as at rest while an answer card waits or sends. A
  // streaming reply in the modal shows its own progress row, so the pill doesn't.
  const pillStatus = (placement: AgentPillPlacement): AgentPillStatus =>
    listening
      ? "listening"
      : transcribing
        ? "transcribing"
        : editingSelection || runningDesktopAction
          ? "thinking"
          : pendingCard && (placement !== "modal" || pendingCard.interaction !== null)
            ? "waiting"
            : cardHolds
              ? "idle"
              : busy &&
                  !answerStarted &&
                  !(placement === "modal" && latest?.role === "assistant" && latest.isStreaming)
                ? "thinking"
                : busy
                  ? "streaming"
                  : "idle";
  // Full on an empty chat, while the user speaks into it too (modal-empty);
  // faint while a draft is typed into it, or while listening or working in a
  // chat; none at rest or while a card waits on the user.
  const glow: AgentModalGlow =
    messages.length === 0 && !refusal
      ? state.draft.trim()
        ? "soft"
        : "strong"
      : (listening || transcribing || busy) && !cardHolds
        ? "soft"
        : "none";
  const notice = desktopActionStatus ?? (state.notice ? t(state.notice) : null);
  const micHint = voice.streamingOnlyProvider
    ? t("agentMode.input.voiceDraftStreamingOnly")
    : undefined;
  const pendingContext = (compact: boolean) =>
    state.selectedContext && (
      <SelectedContextBlock
        text={state.selectedContext.text}
        source={state.selectedContext.source}
        onRemove={() => {
          editTargetRef.current = null;
          dispatch({ type: "setContext", context: null });
        }}
        compact={compact}
      />
    );

  const pill = (placement: "compact" | "typing" | "modal") => (
    <AgentPill
      controls={resolveAgentPillControls(placement, pillStatus(placement))}
      recording={voice.status === "recording"}
      readLevel={voice.readLevel}
      notice={placement === "typing" ? desktopActionStatus : notice}
      noticeDetail={
        !desktopActionStatus &&
        (state.notice === "agentWindow.notices.transcriptionFailed" ||
          state.notice === "agentWindow.notices.micUnavailable")
          ? voiceErrorDetail.current
          : undefined
      }
      micUnavailableHint={micHint}
      micDisabled={micBlocked}
      expandCue={placement === "compact" && nudge.cue}
      inModal={placement === "modal"}
      onAction={handlePillAction}
    />
  );

  // The composer's text answers the question on screen (D3); a key is never
  // typed here. A restored question shows only in the modal, so only the
  // modal's composer answers it.
  const cardFor = (inModal: boolean) => (inModal ? answerableCard : pendingCard);
  const answerQuestion = (key: string, text: string) => {
    answerWithText(key, text);
    dispatch({ type: "setDraft", draft: "" });
  };

  // The user starting on the waiting card (a click or a key in it, in the
  // modal or above the pill) uses up its timed opening.
  const engageCard = (target: EventTarget) => {
    const card =
      target instanceof Element
        ? target.closest("[data-interaction-card], [data-approval-card]")
        : null;
    const key =
      card?.getAttribute("data-interaction-card") ?? card?.getAttribute("data-approval-card");
    if (pendingCard && key === pendingCard.key) nudge.cancel();
  };

  const composer = (inModal: boolean) => {
    const card = cardFor(inModal);
    const answering = card?.interaction === "questions" && card.key !== draftHeldCard;
    return (
      <AgentComposer
        draft={state.draft}
        onDraftChange={(draft) => dispatch({ type: "setDraft", draft })}
        onSubmit={(text) =>
          card && answering ? answerQuestion(card.key, text) : submit(text, true)
        }
        placeholder={
          answering
            ? t("agentWindow.composer.answerPlaceholder")
            : inModal && card?.interaction
              ? // A connect, access, key or settings card above: answered there, never here.
                t("agentWindow.composer.cardPlaceholder")
              : inModal && messages.length > 0
                ? t("agentWindow.composer.followUpPlaceholder")
                : t("agentWindow.composer.placeholder")
        }
        busy={busy}
        answering={answering}
        onStop={editingSelection || runningDesktopAction || offersStop ? stopRequest : undefined}
        onClose={inModal ? () => void close() : undefined}
        onMic={inModal ? () => void startListening() : undefined}
        micDisabled={micBlocked}
        micUnavailableHint={micHint}
        focused={
          surface.shown &&
          keyboardWanted &&
          (card?.interaction !== "apiKey" || state.draft.trim() !== "")
        }
        header={
          <>
            {chat.pickedSkill && (
              <div className="pb-2">
                <SkillChip name={chat.pickedSkill.displayName} onRemove={chat.removePickedSkill} />
              </div>
            )}
            {!inModal && state.selectedContext ? (
              <div className="pb-2">{pendingContext(true)}</div>
            ) : null}
          </>
        }
        className={inModal ? "min-h-21" : "agent-panel h-[145px] w-[510px]"}
      />
    );
  };

  const emptyState = refusal ? (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-8 text-center text-sm text-secondary">
      <BrandMarkIcon size={22} className="text-brand-solid" />
      <p dir="auto">{t(refusal)}</p>
    </div>
  ) : state.input === "keyboard" && !forkOrigin?.parentTitle ? (
    // A fork with nothing of its own yet shows just its chip.
    <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
      <BrandMarkIcon size={22} className="text-brand-solid" />
      <p className="text-lg font-medium text-primary">{t("agentWindow.empty.title")}</p>
      <p className="text-sm text-secondary">{t("agentWindow.empty.description")}</p>
    </div>
  ) : null;

  return (
    <div className="agent-window">
      <div
        className={cn(
          "agent-window-content flex h-full w-full flex-col items-center justify-end",
          (state.layout === "typing" || standalone) && "gap-3"
        )}
        data-shown={surface.shown}
        onPointerDown={(event) => {
          if (cardShown) setCardClicked(true);
          setMovedAway(false);
          engageCard(event.target);
        }}
        onKeyDown={(event) => engageCard(event.target)}
      >
        {state.layout === "modal" ? (
          <AgentModal
            bare={messages.length === 0 && state.input === "voice" && !refusal}
            glow={glow}
            conversationId={conversationId}
            onNewChat={newChat}
            onSelectChat={switchChat}
            onCollapse={() => dispatch({ type: "collapse", pending: Boolean(pendingCard) })}
            footer={
              <div className="flex flex-col items-center gap-2">
                {state.input === "keyboard" && notice && (
                  <p className="self-start px-1 text-xs text-secondary">{notice}</p>
                )}
                {state.selectedContext && <div className="w-full">{pendingContext(false)}</div>}
                {state.input === "keyboard" ? (
                  <div className="w-full">{composer(true)}</div>
                ) : (
                  pill("modal")
                )}
              </div>
            }
          >
            <AgentMessageList
              key={openedChat}
              messages={refusal ? [] : shown}
              forkOrigin={forkOrigin}
              onOpenParent={switchChat}
              busy={busy}
              readAloud={readAloudState}
              onRegenerate={regenerate}
              onFork={forkMessage}
              onFollowUp={followUp}
              onContinue={continueTurn}
              emptyState={emptyState}
            />
          </AgentModal>
        ) : state.layout === "typing" ? (
          <>
            {/* A command held while a card waits brings this back; typing here
                stops the timed opening. */}
            <div onKeyDown={nudge.cancel}>{composer(false)}</div>
            {pill("typing")}
          </>
        ) : standalone && pendingCard ? (
          <>
            {/* The same card as in the modal, so what the user picked carries
                over. Moving the pointer over it stops the timed opening, as
                starting on it does. Neither focus (the window can be given it)
                nor a card laid out under a resting cursor counts: Chromium
                replays that position as a pointerenter with no movement. */}
            <div
              ref={cardFrameRef}
              onPointerMove={(event) => {
                if (event.movementX || event.movementY) nudge.cancel();
              }}
              className="agent-chat-scroll flex max-h-[400px] w-[420px] shrink-0 flex-col overflow-y-auto rounded-2xl border border-default/50 shadow-[var(--shadow-card)] [&>*>*]:my-0"
            >
              <ToolCallCard messageId={pendingCard.messageId} toolCall={pendingCard.toolCall} />
            </div>
            {pill("compact")}
          </>
        ) : (
          pill("compact")
        )}
      </div>
      {/* The assistant edits notes from here; its Undo shows once this window has focus. */}
      <AssistantNoteUndoListener />
    </div>
  );
}
