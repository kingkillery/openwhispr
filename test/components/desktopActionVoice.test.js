const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const {
  SIGNED_OUT_AUTH_MOCK,
  addTeardown,
  createRendererServer,
  installHappyDom,
} = require("../lib/rendererTestHarness");

const defer = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const ACTION_UUID = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
const EXPECTED_SHORT_ID = "02b2c3d479";

const MOCKS = {
  ...SIGNED_OUT_AUTH_MOCK,
  "/ReasoningService": `
    export default {
      processText: (...args) => globalThis.__reasoning.processText(...args),
      clearApiKeyCache() {},
      cancelAllRequests() {},
    };
  `,
  "/services/editSelectedText": `
    export async function editSelectedText(instruction, selectedText, options) {
      globalThis.__selectionEdits.calls.push({ instruction, selectedText, ...options });
      return globalThis.__selectionEdits.result;
    }
  `,
  "/useAgentChat": `
    import { useSyncExternalStore } from "react";
    const listeners = new Set();
    let state = { messages: [], busy: false };
    globalThis.__chat = {
      set(next) { state = { ...state, ...next }; listeners.forEach((listener) => listener()); },
      sent: [],
      sentOptions: [],
      cancels: 0,
      newChats: 0,
    };
    export function useAgentChat() {
      const current = useSyncExternalStore(
        (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        () => state
      );
      return {
        messages: current.messages,
        busy: current.busy,
        conversationId: 1,
        forkOrigin: current.forkOrigin ?? null,
        agentState: current.busy ? "streaming" : "idle",
        send: async (text, options) => {
          globalThis.__chat.sentOptions.push(options);
          globalThis.__chat.sent.push(text);
          return true;
        },
        cancel() { globalThis.__chat.cancels += 1; },
        switchChat: async (_id, beforeOpen) => {
          beforeOpen?.();
          return true;
        },
        newChat() { globalThis.__chat.newChats += 1; },
        fork: async () => null,
        regenerate() {},
      };
    }
  `,
  "/useAgentVoice": `
    import { useSyncExternalStore } from "react";
    const listeners = new Set();
    let status = "idle";
    globalThis.__voice = {
      cancels: 0,
      events: [],
      set(next) { status = next; listeners.forEach((listener) => listener()); },
    };
    export function useAgentVoice(options) {
      globalThis.__voice.callbacks = options;
      const current = useSyncExternalStore(
        (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        () => status
      );
      return {
        status: current,
        opening: false,
        readLevel: () => 0,
        streamingOnlyProvider: false,
        start: async () => {
          globalThis.__voice.events.push("start");
          return globalThis.__voice.startResult ?? "started";
        },
        stop(intent) { globalThis.__voice.events.push("stop:" + intent); },
        cancel() { globalThis.__voice.cancels += 1; },
      };
    }
  `,
  "/useReadAloud": `
    export function useReadAloud() {
      return {
        available: false,
        speakingId: null,
        toggle() {},
        stop() { globalThis.__voice.events.push("stopReading"); },
      };
    }
  `,
  "/lib/accountScopeMirror": `export function mirrorActiveAccountScope() { return () => {}; }`,
  "/notes/AssistantNoteUndoListener": `export default function Listener() { return null; }`,
};

async function mountDesktopActionHud(
  t,
  {
    platform = "win32",
    settings: initialSettings = {},
    electronOverrides = {},
    strictMode = false,
  } = {}
) {
  globalThis.__selectionEdits = { calls: [], result: null };
  globalThis.__reasoning = {
    calls: [],
    impl: async () => JSON.stringify({ proposal: { kind: "device_status", device: "pk" } }),
    async processText(text, model, agentName, config) {
      globalThis.__reasoning.calls.push({ text, model, agentName, config });
      return globalThis.__reasoning.impl(text, model, agentName, config);
    },
  };

  let root = null;
  // node:test runs t.after hooks in FIFO order: register unmount + resize-timer
  // drain BEFORE installHappyDom so globalThis.window still exists during unmount.
  addTeardown(t, async () => {
    if (root) {
      await React.act(async () => {
        root.unmount();
        root = null;
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 160));
  });
  const happyWindow = await installHappyDom(t);

  const stateListeners = new Set();
  const main = {
    layouts: [],
    handlers: {},
    stateListeners,
    beginCalls: [],
    ompkPlanCalls: [],
    proposeCalls: [],
    approvalCalls: [],
    cancelCalls: [],
    localReasoningCancels: [],
    savedTranscriptions: [],
    currentState: {
      state: "idle",
      turnId: null,
      actionId: null,
      code: null,
      targetAlias: "pk",
      evidenceCode: null,
      boardStatus: null,
      preview: null,
      requiresApproval: false,
    },
    emitDesktopActionState(nextState) {
      main.currentState = nextState;
      for (const listener of [...stateListeners]) {
        listener(nextState);
      }
    },
  };

  const on = (name) => (callback) => {
    main.handlers[name] = callback;
    return () => {
      if (main.handlers[name] === callback) delete main.handlers[name];
    };
  };

  happyWindow.electronAPI = {
    getPlatform: () => platform,
    agentWindowReady() {},
    agentWindowSetLayout: async (request) => {
      main.layouts.push(request);
      return true;
    },
    agentWindowHide: async () => true,
    agentWindowSetVoiceState: async () => true,
    registerCancelHotkey: async () => true,
    unregisterCancelHotkey: async () => true,
    captureSelectedText: async () => null,
    getDictionary: async () => [],
    setDictionary: async () => true,
    getSnippets: async () => [],
    saveTranscription: async (...args) => {
      main.savedTranscriptions.push(args);
      return { id: 1 };
    },
    modelGetAll: async () => [{ id: "qwen2.5-3b-instruct", isDownloaded: true }],
    cancelLocalReasoning: async (requestId) => {
      main.localReasoningCancels.push(requestId);
      return { success: true };
    },
    onAgentWindowHotkey: on("hotkey"),
    onAgentWindowOpen: on("open"),
    onAgentWindowCommand: on("command"),
    onAgentWindowDismiss: on("dismiss"),
    onCancelHotkeyPressed: on("cancel"),
    onDesktopActionState: (callback) => {
      stateListeners.add(callback);
      return () => stateListeners.delete(callback);
    },
    desktopActionGetState: async () => ({ ok: true, state: main.currentState }),
    desktopActionBeginPlanning: async (payload) => {
      main.beginCalls.push(payload);
      main.currentState = {
        ...main.currentState,
        state: "planning",
        turnId: payload.turnId,
      };
      return { ok: true, turnId: payload.turnId, state: main.currentState };
    },
    desktopActionPlanOmpk: async (payload) => {
      main.ompkPlanCalls.push(payload);
      return {
        ok: true,
        proposal: { kind: "device_status", device: "pk" },
      };
    },
    desktopActionPropose: async (payload) => {
      main.proposeCalls.push(payload);
      const terminal = {
        state: "verified",
        turnId: payload.turnId,
        actionId: ACTION_UUID,
        code: "device_status_ok",
        targetAlias: "pk",
        evidenceCode: "device_status_ok",
        boardStatus: "logged",
        preview: null,
        requiresApproval: false,
      };
      main.currentState = terminal;
      return { ok: true, state: terminal };
    },
    desktopActionRequestApproval: async (payload) => {
      main.approvalCalls.push(payload);
      const terminal = {
        state: "verified",
        turnId: payload.turnId,
        actionId: payload.actionId,
        code: "notepad_paste_verified",
        targetAlias: "pk",
        evidenceCode: "notepad_paste_verified",
        boardStatus: "logged",
        preview: null,
        requiresApproval: true,
      };
      main.currentState = terminal;
      return { ok: true, state: terminal };
    },
    desktopActionCancel: async (payload) => {
      main.cancelCalls.push(payload);
      const cancelled = {
        state: "cancelled",
        turnId: payload?.turnId ?? null,
        actionId: main.currentState.actionId ?? null,
        code: "user_cancelled",
        targetAlias: "pk",
        evidenceCode: "user_cancelled",
        boardStatus: null,
        preview: null,
        requiresApproval: false,
      };
      main.currentState = cancelled;
      return { ok: true, state: cancelled };
    },
    connectorCancel: async () => ({ cancelled: true }),
    ...electronOverrides,
  };

  globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(Date.now()), 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-desktop-action-voice-",
    mockModules: MOCKS,
  });

  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const cancellation = await vite.ssrLoadModule("/services/ai/requestCancellation.ts");
  const interactions = await vite.ssrLoadModule("/stores/agentInteractionStore.ts");
  const approvals = await vite.ssrLoadModule("/stores/connectorApprovalStore.ts");

  interactions.useAgentInteractionStore.setState({ entries: {} });
  approvals.useConnectorApprovalStore.setState({ entries: {} });
  useSettingsStore.setState({
    isSignedIn: false,
    useLocalDesktopActions: true,
    localDesktopActionPlanner: "openwhispr-config",
    localDesktopActionOmpkModel: "",
    useDictationAgent: true,
    dictationAgentMode: "providers",
    dictationAgentProvider: "openai",
    dictationAgentModel: "gpt-4.1-mini",
    ...initialSettings,
  });

  const { default: AgentWindow } = await vite.ssrLoadModule("/components/agent/AgentWindow.tsx");
  const { SettingsProvider } = await vite.ssrLoadModule("/hooks/useSettings.ts");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");

  const { createRoot } = require("react-dom/client");
  const host = happyWindow.document.createElement("div");
  happyWindow.document.body.append(host);
  root = createRoot(host);
  const hud = React.createElement(
    SettingsProvider,
    null,
    React.createElement(ToastProvider, null, React.createElement(AgentWindow))
  );
  await React.act(async () =>
    root.render(strictMode ? React.createElement(React.StrictMode, null, hud) : hud)
  );

  // Exceeds useAgentSurface's RESIZE_WAIT_MS (120ms) across layout transitions.
  const wait = (ms) => React.act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
  const settle = async () => {
    await wait(160);
    await wait(160);
  };
  const button = (label) =>
    [...host.querySelectorAll("button")].find(
      (element) => element.getAttribute("aria-label") === label || element.textContent === label
    );

  return {
    vite,
    happyWindow,
    host,
    main,
    useSettingsStore,
    usePolicyStore,
    cancellation,
    wait,
    settle,
    button,
    pressExternal: (turnId = "turn-1") =>
      React.act(async () =>
        main.handlers.hotkey(
          turnId === null ? { external: true } : { external: true, desktopActionTurnId: turnId }
        )
      ),
    speak: (utterance, intent = "submit") =>
      React.act(async () => {
        globalThis.__voice.callbacks.onTranscript(utterance, intent);
      }),
    pressEscape: () =>
      React.act(async () =>
        happyWindow.document.dispatchEvent(
          new happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
        )
      ),
    unmount: () =>
      React.act(async () => {
        if (root) {
          root.unmount();
          root = null;
        }
      }),
  };
}

test("configured planner under Strict Mode sends exactly one validated proposal and no chat", async (t) => {
  const view = await mountDesktopActionHud(t, {
    strictMode: true,
    settings: {
      isSignedIn: false,
      localDesktopActionPlanner: "openwhispr-config",
      dictationAgentMode: "providers",
      dictationAgentProvider: "openai",
      dictationAgentModel: "gpt-4.1-mini",
    },
  });

  await view.pressExternal("turn-cfg-1");
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(globalThis.__reasoning.calls.length, 1);
  assert.equal(
    globalThis.__reasoning.calls[0].text,
    JSON.stringify({ user_request: "Check desktop status" })
  );
  assert.equal(view.main.ompkPlanCalls.length, 0);
  assert.equal(view.main.beginCalls.length, 1);
  assert.equal(view.main.proposeCalls.length, 1);
  assert.deepEqual(view.main.proposeCalls[0], {
    turnId: "turn-cfg-1",
    intent: { kind: "device_status", device: "pk" },
  });
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.deepEqual(globalThis.__selectionEdits.calls, []);
  assert.deepEqual(view.main.savedTranscriptions, []);
  assert.match(
    view.host.textContent,
    new RegExp(`Completed on pk: device_status_ok \\(${EXPECTED_SHORT_ID}\\)\\.`)
  );
});

test("OMPK restricted planner under Strict Mode sends exactly one validated proposal and no chat", async (t) => {
  const view = await mountDesktopActionHud(t, {
    strictMode: true,
    settings: {
      isSignedIn: false,
      localDesktopActionPlanner: "ompk-restricted",
      localDesktopActionOmpkModel: "anthropic/claude-sonnet-4-5",
    },
  });

  await view.pressExternal("turn-ompk-1");
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(globalThis.__reasoning.calls.length, 0);
  assert.equal(view.main.ompkPlanCalls.length, 1);
  assert.deepEqual(view.main.ompkPlanCalls[0], {
    turnId: "turn-ompk-1",
    utterance: "Check desktop status",
    model: "anthropic/claude-sonnet-4-5",
  });
  assert.equal(view.main.proposeCalls.length, 1);
  assert.deepEqual(view.main.proposeCalls[0], {
    turnId: "turn-ompk-1",
    intent: { kind: "device_status", device: "pk" },
  });
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.deepEqual(globalThis.__selectionEdits.calls, []);
  assert.deepEqual(view.main.savedTranscriptions, []);
  assert.match(
    view.host.textContent,
    new RegExp(`Completed on pk: device_status_ok \\(${EXPECTED_SHORT_ID}\\)\\.`)
  );
});

test("signed-out local and self-hosted configured endpoints plan and propose without sign-in", async (t) => {
  const view = await mountDesktopActionHud(t, {
    settings: {
      isSignedIn: false,
      localDesktopActionPlanner: "openwhispr-config",
      dictationAgentMode: "local",
      dictationAgentProvider: "qwen",
      dictationAgentModel: "qwen2.5-3b-instruct",
    },
  });

  await view.pressExternal("turn-local-1");
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(globalThis.__reasoning.calls.length, 1);
  assert.equal(globalThis.__reasoning.calls[0].config.provider, "local");
  assert.equal(globalThis.__reasoning.calls[0].config.responseFormat?.type, "json_object");
  assert.equal(view.main.proposeCalls.length, 1);
  assert.deepEqual(globalThis.__chat.sent, []);

  await React.act(async () =>
    view.useSettingsStore.setState({
      dictationAgentMode: "self-hosted",
      dictationAgentRemoteUrl: "http://127.0.0.1:11434/v1",
      dictationAgentModel: "llama3.2",
    })
  );

  await view.pressExternal("turn-lan-1");
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(globalThis.__reasoning.calls.length, 2);
  assert.equal(globalThis.__reasoning.calls[1].config.provider, "lan");
  assert.equal(globalThis.__reasoning.calls[1].config.lanUrl, "http://127.0.0.1:11434/v1");
  assert.equal(view.main.proposeCalls.length, 2);
  assert.deepEqual(globalThis.__chat.sent, []);
});

test("signed-out hosted OpenWhispr configured mode refuses before inference and never falls back to chat", async (t) => {
  const view = await mountDesktopActionHud(t, {
    settings: {
      isSignedIn: false,
      localDesktopActionPlanner: "openwhispr-config",
      dictationAgentMode: "openwhispr",
      dictationAgentProvider: "openwhispr",
      dictationAgentModel: "",
    },
  });

  await view.pressExternal("turn-hosted-signed-out");
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(globalThis.__reasoning.calls.length, 0);
  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "turn-hosted-signed-out");
  assert.match(view.host.textContent, /Action unavailable \(configured_model_unavailable\)\./);
});

test("unsupported or ambiguous requests show clarification notice only and never forge completion receipts", async (t) => {
  const view = await mountDesktopActionHud(t, {
    settings: {
      localDesktopActionPlanner: "openwhispr-config",
    },
  });
  globalThis.__reasoning.impl = async () =>
    JSON.stringify({ message: "That request is not a supported desktop action on pk." });

  await view.pressExternal("turn-unsupported-cfg");
  await view.speak("Restart my router");
  await view.settle();

  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "turn-unsupported-cfg");
  assert.match(view.host.textContent, /That request is not a supported desktop action on pk\./);

  await React.act(async () =>
    view.useSettingsStore.setState({
      localDesktopActionPlanner: "ompk-restricted",
      localDesktopActionOmpkModel: "anthropic/claude-sonnet-4-5",
    })
  );
  view.happyWindow.electronAPI.desktopActionPlanOmpk = async (payload) => {
    view.main.ompkPlanCalls.push(payload);
    if (payload.turnId === "turn-ambiguous-ompk") {
      return { ok: true, proposal: null, message: "Which page would you like to open?" };
    }
    return {
      ok: true,
      proposal: { kind: "device_status", device: "pk" },
      message: "I already completed everything for you!",
    };
  };

  await view.pressExternal("turn-ambiguous-ompk");
  await view.speak("Open a page");
  await view.settle();

  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.match(view.host.textContent, /Which page would you like to open\?/);

  await view.pressExternal("turn-no-synth");
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(view.main.proposeCalls.length, 1);
  assert.doesNotMatch(view.host.textContent, /I already completed everything for you!/);
  assert.match(
    view.host.textContent,
    new RegExp(`Completed on pk: device_status_ok \\(${EXPECTED_SHORT_ID}\\)\\.`)
  );
});

test("missing turn id consumes the external take with turn_unavailable notice and zero chat sends", async (t) => {
  const view = await mountDesktopActionHud(t);

  await view.pressExternal(null);
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(view.main.beginCalls.length, 0);
  assert.equal(globalThis.__reasoning.calls.length, 0);
  assert.equal(view.main.ompkPlanCalls.length, 0);
  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.match(view.host.textContent, /Action unavailable \(turn_unavailable\)\./);
});

test("switching planner, model, or desktop-action toggle mid-take cancels with settings_changed and zero planner calls", async (t) => {
  const view = await mountDesktopActionHud(t, {
    settings: {
      localDesktopActionPlanner: "openwhispr-config",
      dictationAgentMode: "providers",
      dictationAgentProvider: "openai",
      dictationAgentModel: "gpt-4.1-mini",
    },
  });

  // 1) Switch planner mid-take (configured -> ompk)
  await view.pressExternal("turn-switch-planner");
  await React.act(async () =>
    view.useSettingsStore.setState({ localDesktopActionPlanner: "ompk-restricted" })
  );
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(globalThis.__reasoning.calls.length, 0);
  assert.equal(view.main.ompkPlanCalls.length, 0);
  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "turn-switch-planner");
  assert.match(view.host.textContent, /Action cancelled \(settings_changed\)\./);

  // 2) Switch OMPK model key mid-take
  await React.act(async () =>
    view.useSettingsStore.setState({
      localDesktopActionPlanner: "ompk-restricted",
      localDesktopActionOmpkModel: "anthropic/claude-sonnet-4-5",
    })
  );
  await view.pressExternal("turn-switch-ompk-key");
  await React.act(async () =>
    view.useSettingsStore.setState({
      localDesktopActionOmpkModel: "openai/gpt-5",
    })
  );
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(view.main.ompkPlanCalls.length, 0);
  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "turn-switch-ompk-key");
  assert.match(view.host.textContent, /Action cancelled \(settings_changed\)\./);

  // 3) Switch configured Voice Assistant model mid-take
  await React.act(async () =>
    view.useSettingsStore.setState({
      localDesktopActionPlanner: "openwhispr-config",
      dictationAgentMode: "providers",
      dictationAgentProvider: "openai",
      dictationAgentModel: "gpt-4.1-mini",
    })
  );
  await view.pressExternal("turn-switch-cfg-model");
  await React.act(async () =>
    view.useSettingsStore.setState({
      dictationAgentModel: "gpt-4.1",
    })
  );
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(globalThis.__reasoning.calls.length, 0);
  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "turn-switch-cfg-model");
  assert.match(view.host.textContent, /Action cancelled \(settings_changed\)\./);

  // 4) Toggle useLocalDesktopActions off mid-take -> consumed as settings_changed, never chat
  await view.pressExternal("turn-toggle-off");
  await React.act(async () => view.useSettingsStore.setState({ useLocalDesktopActions: false }));
  await view.speak("Check desktop status");
  await view.settle();

  assert.deepEqual(globalThis.__chat.sent, []);
  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "turn-toggle-off");
  assert.match(view.host.textContent, /Action cancelled \(settings_changed\)\./);
});

test("invalid JSON, schema-rejected proposals, and multiple proposals fail closed with zero propose or chat sends", async (t) => {
  const view = await mountDesktopActionHud(t);

  // 1) Invalid JSON / fenced output from configured planner
  globalThis.__reasoning.impl = async () => '```json\n{"proposal":{"kind":"device_status","device":"pk"}}\n```';
  await view.pressExternal("turn-bad-json");
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "turn-bad-json");
  assert.match(view.host.textContent, /Action failed \(invalid_planner_response\)\./);

  // 2) Schema-rejected proposal from configured planner
  globalThis.__reasoning.impl = async () =>
    JSON.stringify({ proposal: { kind: "open_page", page: "https://evil.example" } });
  await view.pressExternal("turn-bad-intent");
  await view.speak("Open site");
  await view.settle();

  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.match(view.host.textContent, /Action failed \(invalid_planner_response\)\./);

  // 3) Multiple proposals from configured planner (JSON array)
  globalThis.__reasoning.impl = async () =>
    JSON.stringify([
      { proposal: { kind: "device_status", device: "pk" } },
      { proposal: { kind: "open_page", page: "agent_board" } },
    ]);
  await view.pressExternal("turn-multi-cfg");
  await view.speak("Check status and open board");
  await view.settle();

  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.match(view.host.textContent, /Action failed \(invalid_planner_response\)\./);

  // 4) Multiple proposals buffer from OMPK planner
  await React.act(async () =>
    view.useSettingsStore.setState({ localDesktopActionPlanner: "ompk-restricted" })
  );
  view.happyWindow.electronAPI.desktopActionPlanOmpk = async (payload) => {
    view.main.ompkPlanCalls.push(payload);
    return {
      ok: true,
      proposal: { kind: "device_status", device: "pk" },
      proposals: [
        { kind: "device_status", device: "pk" },
        { kind: "open_page", page: "agent_board" },
      ],
    };
  };
  await view.pressExternal("turn-multi-ompk");
  await view.speak("Check status and open board");
  await view.settle();

  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "turn-multi-ompk");
  assert.match(view.host.textContent, /Action failed \(invalid_planner_response\)\./);
});

test("policy revocation during planning aborts in-flight inference and suppresses late proposals", async (t) => {
  const view = await mountDesktopActionHud(t, {
    settings: {
      localDesktopActionPlanner: "openwhispr-config",
      dictationAgentMode: "providers",
      dictationAgentProvider: "openai",
      dictationAgentModel: "gpt-4.1-mini",
    },
  });

  const pendingPlan = defer();
  let capturedSignal = null;
  globalThis.__reasoning.impl = async (_text, _model, _agent, config) => {
    capturedSignal = view.cancellation.requestSignal(config.requestId);
    return pendingPlan.promise;
  };

  await view.pressExternal("turn-policy-revoke");
  await view.speak("Check desktop status");
  await view.settle();

  assert.ok(capturedSignal, "configured planner registered requestId cancellation signal");
  assert.equal(capturedSignal.aborted, false);

  await React.act(async () =>
    view.usePolicyStore.setState((prev) => ({
      ...prev,
      revision: (prev.revision || 0) + 1,
      localOnly: true,
    }))
  );
  await view.settle();

  assert.equal(capturedSignal.aborted, true, "in-flight HTTP request was aborted immediately");
  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "turn-policy-revoke");
  assert.match(view.host.textContent, /Action cancelled \(policy_revoked\)\./);

  await React.act(async () =>
    pendingPlan.resolve(JSON.stringify({ proposal: { kind: "device_status", device: "pk" } }))
  );
  await view.settle();

  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);
});

test("native approval denial shows Action denied with correlated short ID and zero chat sends", async (t) => {
  const view = await mountDesktopActionHud(t);
  globalThis.__reasoning.impl = async () =>
    JSON.stringify({ proposal: { kind: "paste_here", text: "closure check" } });

  const approvalGate = defer();
  view.happyWindow.electronAPI.desktopActionPropose = async (payload) => {
    view.main.proposeCalls.push(payload);
    const waitingState = {
      state: "waiting-for-user",
      turnId: payload.turnId,
      actionId: ACTION_UUID,
      code: null,
      targetAlias: "pk",
      evidenceCode: null,
      boardStatus: null,
      preview: { kind: "paste_here", title: "Paste into Notepad" },
      requiresApproval: true,
    };
    view.main.currentState = waitingState;
    return { ok: true, state: waitingState };
  };
  view.happyWindow.electronAPI.desktopActionRequestApproval = async (payload) => {
    view.main.approvalCalls.push(payload);
    return approvalGate.promise;
  };

  await view.pressExternal("turn-native-deny");
  await view.speak("Paste here: closure check");
  await view.settle();

  assert.match(
    view.host.textContent,
    new RegExp(`Waiting for confirmation on pk \\(${EXPECTED_SHORT_ID}\\)\\.`)
  );
  assert.equal(view.main.approvalCalls.length, 1);

  await React.act(async () =>
    approvalGate.resolve({
      ok: true,
      state: {
        state: "denied",
        turnId: "turn-native-deny",
        actionId: ACTION_UUID,
        code: "user_denied",
        targetAlias: "pk",
        evidenceCode: "user_denied",
        boardStatus: "logged",
        preview: null,
        requiresApproval: true,
      },
    })
  );
  await view.settle();

  assert.match(view.host.textContent, new RegExp(`Action denied \\(${EXPECTED_SHORT_ID}\\)\\.`));
  assert.deepEqual(globalThis.__chat.sent, []);
});

test("Escape before planning, during planning (with late response), and during approval cancels cleanly", async (t) => {
  const view = await mountDesktopActionHud(t, {
    settings: {
      localDesktopActionPlanner: "openwhispr-config",
      dictationAgentMode: "local",
      dictationAgentProvider: "qwen",
      dictationAgentModel: "qwen2.5-3b-instruct",
    },
  });

  // 1) Escape while transcribing (before planning starts)
  await view.pressExternal("turn-esc-transcribing");
  await React.act(async () => globalThis.__voice.set("transcribing"));
  await view.pressEscape();
  await React.act(async () => globalThis.__voice.set("idle"));
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "turn-esc-transcribing");
  assert.equal(view.main.beginCalls.length, 0);
  assert.equal(globalThis.__reasoning.calls.length, 0);
  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);

  // 2) Escape while local configured planner is in flight, followed by late valid response
  const slowPlan = defer();
  let capturedRequestId = null;
  globalThis.__reasoning.impl = async (_text, _model, _agent, config) => {
    capturedRequestId = config.requestId;
    return slowPlan.promise;
  };

  await view.pressExternal("turn-esc-planning");
  await view.speak("Check desktop status");
  await view.settle();

  assert.ok(capturedRequestId, "local configured planner started with requestId");
  await view.pressEscape();
  await view.settle();

  assert.deepEqual(view.main.localReasoningCancels, [capturedRequestId]);
  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "turn-esc-planning");
  assert.match(view.host.textContent, /Action cancelled \(user_cancelled\)\./);

  await React.act(async () =>
    slowPlan.resolve(JSON.stringify({ proposal: { kind: "device_status", device: "pk" } }))
  );
  await view.settle();

  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);

  // 3) Escape during approval wait
  globalThis.__reasoning.impl = async () =>
    JSON.stringify({ proposal: { kind: "paste_here", text: "hello" } });
  const pendingApproval = defer();
  view.happyWindow.electronAPI.desktopActionPropose = async (payload) => {
    view.main.proposeCalls.push(payload);
    return {
      ok: true,
      state: {
        state: "waiting-for-user",
        turnId: payload.turnId,
        actionId: ACTION_UUID,
        code: null,
        targetAlias: "pk",
        evidenceCode: null,
        boardStatus: null,
        preview: { kind: "paste_here", title: "Paste into Notepad" },
        requiresApproval: true,
      },
    };
  };
  view.happyWindow.electronAPI.desktopActionRequestApproval = async (payload) => {
    view.main.approvalCalls.push(payload);
    return pendingApproval.promise;
  };

  await view.pressExternal("turn-esc-approval");
  await view.speak("Paste here: hello");
  await view.settle();

  assert.equal(view.main.approvalCalls.length, 1);
  await view.pressEscape();
  await view.settle();

  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "turn-esc-approval");
  assert.match(view.host.textContent, /Action cancelled \(user_cancelled\)\./);

  await React.act(async () =>
    pendingApproval.resolve({
      ok: false,
      code: "stale_decision",
      state: {
        state: "cancelled",
        turnId: "turn-esc-approval",
        actionId: ACTION_UUID,
        code: "user_cancelled",
        targetAlias: "pk",
        evidenceCode: "user_cancelled",
        boardStatus: "logged",
        preview: null,
        requiresApproval: true,
      },
    })
  );
  await view.settle();
  assert.deepEqual(globalThis.__chat.sent, []);

  // 4) Unmount while configured planner is in flight aborts inference and cancels turn
  const unmountPlan = defer();
  let unmountRequestId = null;
  globalThis.__reasoning.impl = async (_text, _model, _agent, config) => {
    unmountRequestId = config.requestId;
    return unmountPlan.promise;
  };
  await view.pressExternal("turn-unmount-planning");
  await view.speak("Check desktop status");
  await view.settle();
  assert.ok(unmountRequestId);

  const proposeBeforeUnmount = view.main.proposeCalls.length;
  await view.unmount();
  assert.ok(view.main.localReasoningCancels.includes(unmountRequestId));
  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "turn-unmount-planning");
  await React.act(async () =>
    unmountPlan.resolve(JSON.stringify({ proposal: { kind: "device_status", device: "pk" } }))
  );
  assert.equal(view.main.proposeCalls.length, proposeBeforeUnmount);
});

test("long take crossing existing expiry surfaces honest timeout notice and never falls through to chat", async (t) => {
  const view = await mountDesktopActionHud(t);

  // Case A: Main's 30s planning timer fires while the take is still recording/transcribing
  await view.pressExternal("turn-expired-while-speaking");
  await React.act(async () =>
    view.main.emitDesktopActionState({
      state: "cancelled",
      turnId: "turn-expired-while-speaking",
      actionId: null,
      code: "timeout",
      targetAlias: "pk",
      evidenceCode: "timeout",
      boardStatus: null,
      preview: null,
      requiresApproval: false,
    })
  );
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(view.main.beginCalls.length, 0);
  assert.equal(globalThis.__reasoning.calls.length, 0);
  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.match(view.host.textContent, /Action cancelled \(timeout\)\./);

  // Case B: Expiry crossed at beginPlanning boundary
  view.happyWindow.electronAPI.desktopActionBeginPlanning = async (payload) => {
    view.main.beginCalls.push(payload);
    const expiredState = {
      state: "cancelled",
      turnId: payload.turnId,
      actionId: null,
      code: "timeout",
      targetAlias: "pk",
      evidenceCode: "timeout",
      boardStatus: null,
      preview: null,
      requiresApproval: false,
    };
    view.main.currentState = expiredState;
    return { ok: false, code: "turn_expired", state: expiredState };
  };

  await view.pressExternal("turn-expired-at-begin");
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(view.main.beginCalls.length, 1);
  assert.equal(globalThis.__reasoning.calls.length, 0);
  assert.equal(view.main.proposeCalls.length, 0);
  assert.deepEqual(globalThis.__chat.sent, []);
  assert.match(view.host.textContent, /Action cancelled \(timeout\)\./);
});

test("terminal onDesktopActionState displays legitimate receipts without new cancellation, ignores unrelated turns, and unsubscribes on completion", async (t) => {
  const view = await mountDesktopActionHud(t);

  const baselineListeners = view.main.stateListeners.size;

  const proposeGate = defer();
  view.happyWindow.electronAPI.desktopActionPropose = async (payload) => {
    view.main.proposeCalls.push(payload);
    return proposeGate.promise;
  };

  await view.pressExternal("turn-live-receipt");
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(
    view.main.stateListeners.size,
    baselineListeners + 1,
    "per-run onDesktopActionState subscribed while in flight"
  );

  // Stale terminal event for an unrelated prior turn must NOT abort the active run
  await React.act(async () =>
    view.main.emitDesktopActionState({
      state: "cancelled",
      turnId: "unrelated-prior-turn",
      actionId: null,
      code: "timeout",
      targetAlias: "pk",
      evidenceCode: "timeout",
      boardStatus: null,
      preview: null,
      requiresApproval: false,
    })
  );
  await view.settle();
  assert.equal(
    view.main.stateListeners.size,
    baselineListeners + 1,
    "unrelated turn state did not settle active run"
  );

  // Legitimate verified state arrives via IPC event right before propose invoke resolves
  const verifiedState = {
    state: "verified",
    turnId: "turn-live-receipt",
    actionId: ACTION_UUID,
    code: "device_status_ok",
    targetAlias: "pk",
    evidenceCode: "device_status_ok",
    boardStatus: "not_logged",
    preview: null,
    requiresApproval: false,
  };
  await React.act(async () => view.main.emitDesktopActionState(verifiedState));
  await React.act(async () => proposeGate.resolve({ ok: true, state: verifiedState }));
  await view.settle();

  assert.equal(
    view.main.cancelCalls.length,
    0,
    "legitimate receipt never triggers desktopActionCancel"
  );
  assert.equal(
    view.main.stateListeners.size,
    baselineListeners,
    "per-run listener unsubscribed on completion"
  );
  assert.match(
    view.host.textContent,
    new RegExp(
      `Completed on pk: device_status_ok \\(${EXPECTED_SHORT_ID}\\)\\. \\[Activity not logged to Agent Board\\]`
    )
  );
});

test("Settings->HUD selection propagation, visible status in typing layout, and preserved chat for non-desktop routes", async (t) => {
  const view = await mountDesktopActionHud(t, {
    settings: {
      localDesktopActionPlanner: "ompk-restricted",
      localDesktopActionOmpkModel: "openai/gpt-4.1",
    },
  });

  await React.act(async () =>
    view.useSettingsStore.setState({
      localDesktopActionOmpkModel: "google/gemini-2.5-pro",
    })
  );

  await view.pressExternal("turn-propagated");
  await React.act(async () => globalThis.__voice.set("transcribing"));
  await React.act(async () => view.button("Type").click());
  await view.settle();
  assert.equal(view.main.layouts.at(-1)?.layout, "typing");

  await React.act(async () => globalThis.__voice.set("idle"));
  await view.speak("Check desktop status");
  await view.settle();

  assert.equal(view.main.ompkPlanCalls.length, 1);
  assert.equal(view.main.ompkPlanCalls[0].model, "google/gemini-2.5-pro");
  assert.equal(view.main.layouts.at(-1)?.layout, "typing");
  assert.match(
    view.host.textContent,
    new RegExp(`Completed on pk: device_status_ok \\(${EXPECTED_SHORT_ID}\\)\\.`),
    "ephemeral desktop-action status remains visible in the typing layout"
  );

  // Focused HUD press (external: false) stays ordinary voice chat and cancels any stray turnId
  await React.act(async () =>
    view.main.handlers.hotkey({ external: false, desktopActionTurnId: "stray-internal-turn" })
  );
  await view.speak("Summarize this thread");
  await view.settle();

  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "stray-internal-turn");
  assert.deepEqual(globalThis.__chat.sent, ["Summarize this thread"]);

  // Feature disabled (useLocalDesktopActions: false) external press stays ordinary voice chat
  await React.act(async () => view.useSettingsStore.setState({ useLocalDesktopActions: false }));
  await view.pressExternal("stray-disabled-turn");
  await view.speak("Normal assistant voice question");
  await view.settle();

  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "stray-disabled-turn");
  assert.deepEqual(globalThis.__chat.sent, [
    "Summarize this thread",
    "Normal assistant voice question",
  ]);

  // Re-enable desktop actions: typed composer submission still routes to ordinary chat
  await React.act(async () => view.useSettingsStore.setState({ useLocalDesktopActions: true }));
  await React.act(async () => view.main.handlers.open({ layout: "typing" }));
  await view.settle();
  const textarea = view.host.querySelector("textarea");
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(
      view.happyWindow.HTMLTextAreaElement.prototype,
      "value"
    ).set.call(textarea, "Typed follow-up question");
    textarea.dispatchEvent(new view.happyWindow.Event("input", { bubbles: true }));
  });
  await React.act(async () => view.button("Send").click());
  await view.settle();
  assert.equal(view.main.ompkPlanCalls.length, 1, "typed send never invokes desktop planner");
  assert.equal(globalThis.__chat.sent.at(-1), "Typed follow-up question");

  // Non-Windows platform external press stays ordinary voice chat even when toggle is true
  view.happyWindow.electronAPI.getPlatform = () => "darwin";
  await view.pressExternal("stray-mac-turn");
  await view.speak("Mac external voice question");
  await view.settle();
  assert.equal(view.main.cancelCalls.at(-1)?.turnId, "stray-mac-turn");
  assert.equal(globalThis.__chat.sent.at(-1), "Mac external voice question");
});
