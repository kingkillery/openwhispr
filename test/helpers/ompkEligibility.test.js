"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const os = require("node:os");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { act } = React;

const {
  ALLOWED_RESTRICTED_APIS,
  restrictedModelReason,
  sortOmpkModels,
  formatModelSummary,
  resolveRestrictedModel,
  executeRestrictedPlan,
} = require("../../src/helpers/ompkModelSidecar.ts");
const {
  registerDesktopActionIpc,
  validateAssistantOrSettingsSender,
  queryOmpkPlannerPolicy,
} = require("../../src/helpers/desktopActionIpc");
const { DesktopActionController } = require("../../src/helpers/desktopActionController");
const { managedPolicy } = require("./harness/policyFixtures");
const {
  createRendererServer,
  installHappyDom,
} = require("../lib/rendererTestHarness");

function loadRealDesktopActionPolicyAdapter() {
  const originalLoad = Module._load;
  const electronStub = {
    app: {
      getPath: () => os.tmpdir(),
      getName: () => "openwhispr-test",
      getVersion: () => "1.11.1",
      isPackaged: false,
      on() {},
    },
    ipcMain: { handle() {}, on() {}, removeHandler() {} },
    net: { fetch: async () => new Response("{}") },
    BrowserWindow: class BrowserWindow {
      static getAllWindows() {
        return [];
      }
      static fromWebContents() {
        return null;
      }
    },
    shell: {},
    dialog: {},
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
    systemPreferences: { getMediaAccessStatus: () => "granted" },
    session: { fromPartition: () => ({}) },
    clipboard: {},
    nativeImage: {},
    globalShortcut: {},
    utilityProcess: {},
    MessageChannelMain: class {},
  };

  Module._load = function loadWithElectronStub(request, parent, isMain) {
    if (request === "electron") return electronStub;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const IPCHandlers = require("../../src/helpers/ipcHandlers");
    return IPCHandlers.createDesktopActionPolicyAdapter;
  } finally {
    Module._load = originalLoad;
  }
}

const createDesktopActionPolicyAdapter = loadRealDesktopActionPolicyAdapter();

function makeTrustedWindow(id, url = "file:///C:/app/index.html") {
  const mainFrame = { url };
  const webContents = {
    id,
    mainFrame,
    getURL: () => url,
    send() {},
  };
  return {
    isDestroyed: () => false,
    webContents,
    topEvent: { sender: webContents, senderFrame: mainFrame },
    nestedEvent: {
      sender: webContents,
      senderFrame: { url: "https://evil.example/subframe" },
    },
  };
}

function createFakeIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  };
}

describe("OMPK restrictedModelReason & catalog eligibility", () => {
  it("accepts all 12 direct API transports when supportsTools is undefined or true", () => {
    const expectedApis = [
      "anthropic-messages",
      "bedrock-converse-stream",
      "openai-completions",
      "openai-responses",
      "openrouter",
      "openai-codex-responses",
      "azure-openai-responses",
      "google-generative-ai",
      "google-gemini-cli",
      "google-vertex",
      "google-interactions",
      "ollama-chat",
    ];
    assert.deepEqual([...ALLOWED_RESTRICTED_APIS].sort(), [...expectedApis].sort());

    for (const api of expectedApis) {
      assert.equal(
        restrictedModelReason({ provider: "openai", api, supportsTools: undefined }),
        null,
        `expected ${api} with supportsTools:undefined to be eligible`
      );
      assert.equal(
        restrictedModelReason({ provider: "openai", api, supportsTools: true }),
        null,
        `expected ${api} with supportsTools:true to be eligible`
      );
    }
  });

  it("rejects tool-less models (supportsTools === false) with no_native_tools", () => {
    assert.equal(
      restrictedModelReason({
        provider: "openai",
        api: "openai-responses",
        supportsTools: false,
      }),
      "no_native_tools"
    );
    assert.equal(
      restrictedModelReason({
        provider: "anthropic",
        api: "anthropic-messages",
        supportsTools: false,
      }),
      "no_native_tools"
    );
  });

  it("rejects meta-muse-code BEFORE API allowlisting even with api === openai-responses", () => {
    assert.equal(
      restrictedModelReason({
        provider: "meta-muse-code",
        api: "openai-responses",
        supportsTools: true,
      }),
      "unsupported_adapter"
    );
    assert.equal(
      restrictedModelReason({
        provider: "meta-muse-code",
        api: "openai-responses",
        supportsTools: undefined,
      }),
      "unsupported_adapter"
    );
    // Provider check precedes supportsTools check
    assert.equal(
      restrictedModelReason({
        provider: "meta-muse-code",
        api: "openai-responses",
        supportsTools: false,
      }),
      "unsupported_adapter"
    );
  });

  it("fails closed on unknown, missing, and agent-backed APIs with unsupported_adapter", () => {
    for (const api of [
      "cursor-agent",
      "gitlab-duo-agent",
      "devin-agent",
      "unknown-custom-api",
      "",
      undefined,
    ]) {
      assert.equal(
        restrictedModelReason({ provider: "custom", api, supportsTools: true }),
        "unsupported_adapter",
        `expected api=${String(api)} to return unsupported_adapter`
      );
    }
  });

  it("retains the six summary fields and adds unavailableReason on every row", () => {
    const summaryEligible = formatModelSummary({
      provider: "anthropic",
      id: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      api: "anthropic-messages",
      reasoning: true,
      contextWindow: 200000,
    });
    assert.deepEqual(summaryEligible, {
      key: "anthropic/claude-sonnet-4-5",
      provider: "anthropic",
      id: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      reasoning: true,
      contextWindow: 200000,
      unavailableReason: null,
    });

    const summaryMuse = formatModelSummary({
      provider: "meta-muse-code",
      id: "muse-1",
      name: "Muse 1",
      api: "openai-responses",
      reasoning: false,
      contextWindow: null,
    });
    assert.deepEqual(summaryMuse, {
      key: "meta-muse-code/muse-1",
      provider: "meta-muse-code",
      id: "muse-1",
      name: "Muse 1",
      reasoning: false,
      contextWindow: null,
      unavailableReason: "unsupported_adapter",
    });

    const summaryNoTools = formatModelSummary({
      provider: "openai",
      id: "o1-no-tools",
      api: "openai-completions",
      supportsTools: false,
    });
    assert.equal(summaryNoTools.name, "o1-no-tools");
    assert.equal(summaryNoTools.unavailableReason, "no_native_tools");
  });
});

describe("OMPK model resolution and planning guardrails", () => {
  const mixedModels = [
    {
      provider: "cursor",
      id: "alpha-agent",
      name: "Cursor Agent",
      api: "cursor-agent",
    },
    {
      provider: "anthropic",
      id: "claude-no-tools",
      name: "Claude No Tools",
      api: "anthropic-messages",
      supportsTools: false,
    },
    {
      provider: "meta-muse-code",
      id: "muse-1",
      name: "Muse 1",
      api: "openai-responses",
      supportsTools: true,
    },
    {
      provider: "openai",
      id: "gpt-5",
      name: "GPT-5",
      api: "openai-responses",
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

  it("sorts by provider/id and selects the FIRST ELIGIBLE model when selection is blank", () => {
    const sorted = sortOmpkModels(mixedModels);
    assert.deepEqual(
      sorted.map((m) => `${m.provider}/${m.id}`),
      [
        "anthropic/claude-no-tools",
        "anthropic/claude-sonnet-4-5",
        "cursor/alpha-agent",
        "meta-muse-code/muse-1",
        "openai/gpt-5",
      ]
    );

    // First sorted row is anthropic/claude-no-tools (ineligible), so default skips to anthropic/claude-sonnet-4-5
    const resolved = resolveRestrictedModel(mixedModels, "");
    assert.equal(resolved.ok, true);
    assert.equal(`${resolved.model.provider}/${resolved.model.id}`, "anthropic/claude-sonnet-4-5");

    const resolvedUndef = resolveRestrictedModel(mixedModels, undefined);
    assert.equal(resolvedUndef.ok, true);
    assert.equal(
      `${resolvedUndef.model.provider}/${resolvedUndef.model.id}`,
      "anthropic/claude-sonnet-4-5"
    );
  });

  it("returns model_unavailable when catalog is empty or contains no eligible models", () => {
    const none = resolveRestrictedModel([], undefined);
    assert.equal(none.ok, false);
    assert.equal(none.code, "model_unavailable");

    const onlyBad = resolveRestrictedModel(
      [
        { provider: "meta-muse-code", id: "muse-1", api: "openai-responses" },
        { provider: "openai", id: "o1", api: "openai-responses", supportsTools: false },
        { provider: "cursor", id: "c1", api: "cursor-agent" },
      ],
      ""
    );
    assert.equal(onlyBad.ok, false);
    assert.equal(onlyBad.code, "model_unavailable");
  });

  it("rejects explicit incompatible or absent keys BEFORE credential lookup or provider call", async () => {
    let getApiKeyCalls = 0;
    let getApiKeyForProviderCalls = 0;
    let completeSimpleCalls = 0;

    const modelRegistry = {
      getAvailable: () => mixedModels,
      refresh: async () => {},
      getApiKey: async () => {
        getApiKeyCalls += 1;
        return "secret";
      },
      getApiKeyForProvider: async () => {
        getApiKeyForProviderCalls += 1;
        return "secret";
      },
    };
    const completeSimple = async () => {
      completeSimpleCalls += 1;
      return {
        content: [
          {
            type: "toolCall",
            name: "pk_desktop_action",
            arguments: { kind: "device_status", device: "pk" },
          },
        ],
      };
    };
    const ac = new AbortController();

    // 1. Absent / stale saved key -> model_unavailable
    const absent = await executeRestrictedPlan({
      modelRegistry,
      completeSimple,
      utterance: "check desktop status",
      modelSelector: "openai/retired-gone",
      signal: ac.signal,
    });
    assert.equal(absent.kind, "result");
    assert.equal(absent.result.ok, false);
    assert.equal(absent.result.code, "model_unavailable");

    // 2. Explicit tool-less model -> model_incompatible
    const noTools = await executeRestrictedPlan({
      modelRegistry,
      completeSimple,
      utterance: "check desktop status",
      modelSelector: "anthropic/claude-no-tools",
      signal: ac.signal,
    });
    assert.equal(noTools.kind, "result");
    assert.equal(noTools.result.ok, false);
    assert.equal(noTools.result.code, "model_incompatible");
    assert.equal(noTools.result.unavailableReason, "no_native_tools");

    // 3. Explicit meta-muse-code + openai-responses -> model_incompatible
    const muse = await executeRestrictedPlan({
      modelRegistry,
      completeSimple,
      utterance: "check desktop status",
      modelSelector: "meta-muse-code/muse-1",
      signal: ac.signal,
    });
    assert.equal(muse.kind, "result");
    assert.equal(muse.result.ok, false);
    assert.equal(muse.result.code, "model_incompatible");
    assert.equal(muse.result.unavailableReason, "unsupported_adapter");

    // Zero credential lookups and zero provider calls across all three rejections
    assert.equal(getApiKeyCalls, 0);
    assert.equal(getApiKeyForProviderCalls, 0);
    assert.equal(completeSimpleCalls, 0);

    // 4. Eligible default selection resolves first compatible model and runs once
    const eligible = await executeRestrictedPlan({
      modelRegistry,
      completeSimple,
      utterance: "check desktop status",
      modelSelector: "",
      signal: ac.signal,
    });
    assert.equal(eligible.kind, "result");
    assert.equal(eligible.result.ok, true);
    assert.equal(eligible.result.model, "anthropic/claude-sonnet-4-5");
    assert.deepEqual(eligible.result.proposal, { kind: "device_status", device: "pk" });
    assert.equal(getApiKeyForProviderCalls, 1);
    assert.equal(completeSimpleCalls, 1);
  });
});

describe("desktopActionIpc frame guard and real controller policy parity", () => {
  it("guards both desktop-action-get-config and desktop-action-list-ompk-models against unauthorized frames", async () => {
    const assistantWin = makeTrustedWindow(10, "http://localhost:5174/?agent=true");
    const settingsWin = makeTrustedWindow(20, "file:///C:/app/index.html");
    const foreignWin = makeTrustedWindow(99, "file:///C:/app/index.html");
    const evilOriginWin = makeTrustedWindow(30, "https://evil.example/settings");

    let listCalls = 0;
    let refreshCalls = 0;
    const ompkSidecarClient = {
      getConfigStatus: () => ({ ready: true }),
      listModels: async () => {
        listCalls += 1;
        return {
          ok: true,
          models: [
            formatModelSummary({
              provider: "anthropic",
              id: "claude-sonnet-4-5",
              api: "anthropic-messages",
            }),
          ],
        };
      },
      refreshModels: async () => {
        refreshCalls += 1;
        return {
          ok: true,
          models: [
            formatModelSummary({
              provider: "meta-muse-code",
              id: "muse-1",
              api: "openai-responses",
            }),
          ],
        };
      },
    };

    const controller = new DesktopActionController({
      platform: "win32",
      client: { getConfigStatus: () => ({ ready: true, missing: [] }) },
      ompkPlannerRunner: async () => ({ ok: true, proposal: null, message: "noop" }),
    });
    const fakeIpc = createFakeIpcMain();
    registerDesktopActionIpc({
      desktopActionController: controller,
      agentWindowManager: { window: assistantWin },
      ompkSidecarClient,
      getSettingsWindow: () => settingsWin,
      ipcMain: fakeIpc,
    });

    const getConfig = fakeIpc.handlers.get("desktop-action-get-config");
    const listModels = fakeIpc.handlers.get("desktop-action-list-ompk-models");

    // Foreign window rejected for both config and list
    assert.equal(getConfig(foreignWin.topEvent).ok, false);
    assert.equal(getConfig(foreignWin.topEvent).code, "unauthorized_window");
    const foreignList = await listModels(foreignWin.topEvent, {});
    assert.equal(foreignList.ok, false);
    assert.equal(foreignList.code, "unauthorized_window");
    assert.deepEqual(foreignList.models, []);

    // Nested frame inside Settings rejected for both config and list
    assert.equal(getConfig(settingsWin.nestedEvent).ok, false);
    assert.equal(getConfig(settingsWin.nestedEvent).code, "nested_frame_rejected");
    const nestedList = await listModels(settingsWin.nestedEvent, {});
    assert.equal(nestedList.ok, false);
    assert.equal(nestedList.code, "nested_frame_rejected");

    // Disallowed origin inside trusted window rejected
    const badOriginCheck = validateAssistantOrSettingsSender(evilOriginWin.topEvent, {
      agentWindowManager: { window: evilOriginWin },
    });
    assert.equal(badOriginCheck.ok, false);
    assert.equal(badOriginCheck.code, "unauthorized_origin");

    assert.equal(listCalls, 0);
    assert.equal(refreshCalls, 0);

    // Trusted Assistant and Settings top-frames succeed; refresh rows carry unavailableReason
    const cfgFromSettings = getConfig(settingsWin.topEvent);
    assert.equal(cfgFromSettings.ok, true);
    assert.equal(cfgFromSettings.ompkPlanAllowed, true);
    assert.equal(cfgFromSettings.ompkPlanReason, null);

    const cfgFromAssistant = getConfig(assistantWin.topEvent);
    assert.equal(cfgFromAssistant.ok, true);
    assert.equal(cfgFromAssistant.ompkPlanAllowed, true);

    const refreshed = await listModels(settingsWin.topEvent, { refresh: true });
    assert.equal(refreshed.ok, true);
    assert.equal(refreshCalls, 1);
    assert.equal(refreshed.models[0].key, "meta-muse-code/muse-1");
    assert.equal(refreshed.models[0].unavailableReason, "unsupported_adapter");

    await controller.dispose();
  });

  it("enforces managed localOnly and org policy denial via the REAL IPCHandlers.createDesktopActionPolicyAdapter and DesktopActionController without calling sidecar", async () => {
    assert.equal(typeof createDesktopActionPolicyAdapter, "function");
    const settingsWin = makeTrustedWindow(21, "file:///C:/app/index.html");
    const listeners = new Set();

    let currentSnapshot = {
      success: true,
      managed: true,
      localOnly: true,
      revision: 1,
      policy: {
        ...managedPolicy({
          llm: { allowedModes: ["local"], allowedByokProviders: [] },
        }),
        features: { agentEnabled: true, webSearchEnabled: false },
      },
    };

    let sidecarCalls = 0;
    const ompkSidecarClient = {
      getConfigStatus: () => ({ ready: true }),
      listModels: async () => {
        sidecarCalls += 1;
        return {
          ok: true,
          models: [
            formatModelSummary({
              provider: "anthropic",
              id: "claude-sonnet-4-5",
              api: "anthropic-messages",
            }),
          ],
        };
      },
      refreshModels: async () => {
        sidecarCalls += 1;
        return { ok: true, models: [] };
      },
    };

    const controller = new DesktopActionController({
      platform: "win32",
      client: { getConfigStatus: () => ({ ready: true, missing: [] }) },
      ompkPlannerRunner: async () => ({ ok: true, proposal: null, message: "noop" }),
    });
    controller.setPolicyManager(
      createDesktopActionPolicyAdapter({
        getCurrent: () => currentSnapshot,
        getAppVersion: () => "1.11.1",
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      })
    );

    const fakeIpc = createFakeIpcMain();
    registerDesktopActionIpc({
      desktopActionController: controller,
      agentWindowManager: { window: null },
      ompkSidecarClient,
      getSettingsWindow: () => settingsWin,
      ipcMain: fakeIpc,
    });

    const getConfig = fakeIpc.handlers.get("desktop-action-get-config");
    const listModels = fakeIpc.handlers.get("desktop-action-list-ompk-models");

    // 1. Managed localOnly -> blocked in config AND list/refresh, zero sidecar calls, read-only (idle)
    const cfgLocalOnly = getConfig(settingsWin.topEvent);
    assert.equal(cfgLocalOnly.ok, true);
    assert.equal(cfgLocalOnly.ompkPlanAllowed, false);
    assert.equal(cfgLocalOnly.ompkPlanReason, "policy_remote_model_blocked");
    assert.equal(controller.getPublicState().state, "idle");

    const listedLocalOnly = await listModels(settingsWin.topEvent, {});
    assert.equal(listedLocalOnly.ok, false);
    assert.equal(listedLocalOnly.code, "policy_remote_model_blocked");
    assert.deepEqual(listedLocalOnly.models, []);

    const refreshedLocalOnly = await listModels(settingsWin.topEvent, { refresh: true });
    assert.equal(refreshedLocalOnly.ok, false);
    assert.equal(refreshedLocalOnly.code, "policy_remote_model_blocked");
    assert.deepEqual(refreshedLocalOnly.models, []);
    assert.equal(sidecarCalls, 0);

    // 2. Managed org policy (not localOnly, but ompk provider disallowed under managed policy) -> still blocked
    currentSnapshot = {
      success: true,
      managed: true,
      localOnly: false,
      revision: 2,
      policy: {
        ...managedPolicy({
          llm: { allowedModes: ["providers"], allowedByokProviders: ["openai"] },
        }),
        features: { agentEnabled: true, webSearchEnabled: false },
      },
    };
    const cfgManaged = getConfig(settingsWin.topEvent);
    assert.equal(cfgManaged.ompkPlanAllowed, false);
    assert.equal(cfgManaged.ompkPlanReason, "policy_remote_model_blocked");
    const listedManaged = await listModels(settingsWin.topEvent, {});
    assert.equal(listedManaged.ok, false);
    assert.equal(listedManaged.code, "policy_remote_model_blocked");
    assert.equal(sidecarCalls, 0);

    // 3. Managed unresolved -> managed_policy_unresolved
    currentSnapshot = {
      success: false,
      managed: true,
      localOnly: false,
      revision: 3,
      policy: null,
    };
    const cfgUnresolved = getConfig(settingsWin.topEvent);
    assert.equal(cfgUnresolved.ompkPlanAllowed, false);
    assert.equal(cfgUnresolved.ompkPlanReason, "managed_policy_unresolved");

    // 4. Managed agent disabled -> policy_blocked
    currentSnapshot = {
      success: true,
      managed: true,
      localOnly: false,
      revision: 4,
      policy: {
        ...managedPolicy({
          llm: { allowedModes: ["local"] },
        }),
        features: { agentEnabled: false, webSearchEnabled: false },
      },
    };
    const cfgAgentOff = getConfig(settingsWin.topEvent);
    assert.equal(cfgAgentOff.ompkPlanAllowed, false);
    assert.equal(cfgAgentOff.ompkPlanReason, "policy_blocked");

    // 5. Unmanaged -> allowed, list recomputes policy and invokes sidecar once
    currentSnapshot = {
      success: true,
      managed: false,
      localOnly: false,
      revision: 5,
      policy: null,
    };
    const cfgAllowed = getConfig(settingsWin.topEvent);
    assert.equal(cfgAllowed.ompkPlanAllowed, true);
    assert.equal(cfgAllowed.ompkPlanReason, null);
    const listedAllowed = await listModels(settingsWin.topEvent, {});
    assert.equal(listedAllowed.ok, true);
    assert.equal(sidecarCalls, 1);

    // 6. Policy flips back to localOnly -> refresh recomputes policy and refuses without sidecar
    currentSnapshot = {
      success: true,
      managed: false,
      localOnly: true,
      revision: 6,
      policy: null,
    };
    const blockedRefresh = await listModels(settingsWin.topEvent, { refresh: true });
    assert.equal(blockedRefresh.ok, false);
    assert.equal(blockedRefresh.code, "policy_remote_model_blocked");
    assert.equal(sidecarCalls, 1);

    await controller.dispose();
  });

  it("also enforces managed/localOnly denial when policyManager exposes getState() on a real DesktopActionController", async () => {
    const settingsWin = makeTrustedWindow(22, "file:///C:/app/index.html");
    let sidecarCalls = 0;
    const controller = new DesktopActionController({
      platform: "win32",
      policyManager: {
        getState: () => ({
          managed: true,
          resolved: true,
          agentAllowed: true,
          localOnly: true,
          epoch: 4,
        }),
      },
      client: { getConfigStatus: () => ({ ready: true, missing: [] }) },
      ompkPlannerRunner: async () => ({ ok: true }),
    });
    const fakeIpc = createFakeIpcMain();
    registerDesktopActionIpc({
      desktopActionController: controller,
      agentWindowManager: { window: null },
      ompkSidecarClient: {
        getConfigStatus: () => ({ ready: true }),
        listModels: async () => {
          sidecarCalls += 1;
          return { ok: true, models: [] };
        },
      },
      getSettingsWindow: () => settingsWin,
      ipcMain: fakeIpc,
    });

    const cfg = fakeIpc.handlers.get("desktop-action-get-config")(settingsWin.topEvent);
    assert.equal(cfg.ok, true);
    assert.equal(cfg.ompkPlanAllowed, false);
    assert.equal(cfg.ompkPlanReason, "policy_remote_model_blocked");

    const listed = await fakeIpc.handlers.get("desktop-action-list-ompk-models")(
      settingsWin.topEvent,
      {}
    );
    assert.equal(listed.ok, false);
    assert.equal(listed.code, "policy_remote_model_blocked");
    assert.equal(sidecarCalls, 0);

    await controller.dispose();
  });

  it("fails closed with policy_unavailable when controller lacks getPlannerPolicyStatus", async () => {
    const settingsWin = makeTrustedWindow(23, "file:///C:/app/index.html");
    let sidecarCalls = 0;
    const legacyController = {
      client: { getConfigStatus: () => ({ ready: true, missing: [] }) },
      ompkPlannerRunner: async () => ({ ok: true }),
    };

    assert.deepEqual(queryOmpkPlannerPolicy(legacyController), {
      allowed: false,
      reason: "policy_unavailable",
      epoch: 0,
    });

    const fakeIpc = createFakeIpcMain();
    registerDesktopActionIpc({
      desktopActionController: legacyController,
      agentWindowManager: { window: null },
      ompkSidecarClient: {
        getConfigStatus: () => ({ ready: true }),
        listModels: async () => {
          sidecarCalls += 1;
          return { ok: true, models: [] };
        },
      },
      getSettingsWindow: () => settingsWin,
      ipcMain: fakeIpc,
    });

    const cfg = fakeIpc.handlers.get("desktop-action-get-config")(settingsWin.topEvent);
    assert.equal(cfg.ok, true);
    assert.equal(cfg.ompkPlanAllowed, false);
    assert.equal(cfg.ompkPlanReason, "policy_unavailable");

    const listed = await fakeIpc.handlers.get("desktop-action-list-ompk-models")(
      settingsWin.topEvent,
      {}
    );
    assert.equal(listed.ok, false);
    assert.equal(listed.code, "policy_unavailable");
    assert.equal(sidecarCalls, 0);
  });
});

describe("DictationAgentSettings policy, bridge, and compatibility UI", () => {
  it("renders policy disable, bridge warning for either planner, incompatible reasons, absent saved key, empty vs no-compatible, refresh, and latest-request-wins without rewriting persisted prefs", async (t) => {
    const happyWindow = await installHappyDom(t);
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { platform: "Win32", userAgent: "Windows" },
    });
    t.after(() => {
      if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
      else delete globalThis.navigator;
    });

    const configResolvers = [];
    const listResolvers = [];
    let configCallCount = 0;
    let listCallCount = 0;

    happyWindow.electronAPI = {
      desktopActionGetConfig: () => {
        configCallCount += 1;
        return new Promise((resolve) => configResolvers.push(resolve));
      },
      desktopActionListOmpkModels: (payload) => {
        listCallCount += 1;
        return new Promise((resolve) => listResolvers.push({ resolve, payload }));
      },
    };

    const vite = await createRendererServer(t, {
      mockModules: {
        "react-i18next": `export const useTranslation = () => ({ t: (key) => key });`,
        "/InferenceConfigEditor": `export default function InferenceConfigEditor() { return null; }`,
        "/PromptStudio": `export default function PromptStudio() { return null; }`,
        "/hooks/useDialogs": `export const useDialogs = () => ({ showAlertDialog: () => {} });`,
        "/hooks/useScreenRecordingPermission": `export const useScreenRecordingPermission = () => ({ isMacOS: false, granted: false, supported: false, needsRelaunch: false, request: async () => {} });`,
        "/utils/agentName": `export const useAgentName = () => ({ agentName: "Agent", setAgentName: () => {} });`,
      },
    });

    const settingsMod = await vite.ssrLoadModule("/components/settings/DictationAgentSettings.tsx");
    const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
    const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
    const {
      default: DictationAgentSettings,
      deriveDesktopActionSettingsView,
      formatOmpkUnavailableReason,
    } = settingsMod;

    // Pure helper checks: empty vs no_compatible & plain reasons
    assert.equal(
      formatOmpkUnavailableReason("no_native_tools"),
      "does not support native tool calling"
    );
    assert.equal(formatOmpkUnavailableReason("unsupported_adapter"), "unsupported adapter");

    const emptyView = deriveDesktopActionSettingsView({
      configState: {
        loading: false,
        loaded: true,
        error: null,
        config: {
          ok: true,
          platformSupported: true,
          bridgeReady: true,
          bridgeMissing: [],
          ompkRestrictedAvailable: true,
          ompkSidecarReady: true,
          ompkPlanAllowed: true,
          ompkPlanReason: null,
        },
      },
      modelsState: { loading: false, loaded: true, error: null, models: [] },
      selectedModelKey: "",
    });
    assert.equal(emptyView.emptyCatalogKind, "empty");

    const noCompatView = deriveDesktopActionSettingsView({
      configState: {
        loading: false,
        loaded: true,
        error: null,
        config: {
          ok: true,
          platformSupported: true,
          bridgeReady: false,
          bridgeMissing: ["bun.exe"],
          ompkRestrictedAvailable: true,
          ompkSidecarReady: true,
          ompkPlanAllowed: true,
          ompkPlanReason: null,
        },
      },
      modelsState: {
        loading: false,
        loaded: true,
        error: null,
        models: [
          {
            key: "meta-muse-code/muse-1",
            provider: "meta-muse-code",
            id: "muse-1",
            name: "Muse 1",
            reasoning: false,
            contextWindow: null,
            unavailableReason: "unsupported_adapter",
          },
        ],
      },
      selectedModelKey: "",
    });
    assert.equal(noCompatView.emptyCatalogKind, "no_compatible");
    assert.match(noCompatView.bridgeNotReadyMessage || "", /bun\.exe/);

    // Configure persisted state: ompk-restricted + stale saved key (must NEVER be auto-rewritten)
    usePolicyStore.setState({
      status: "unmanaged",
      managed: false,
      revision: 1,
      policy: null,
    });
    useSettingsStore.setState({
      useDictationAgent: true,
      useLocalDesktopActions: true,
      localDesktopActionPlanner: "ompk-restricted",
      localDesktopActionOmpkModel: "openai/removed-key",
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(React.createElement(DictationAgentSettings));
      });

    assert.equal(configCallCount, 1);
    assert.equal(listCallCount, 1);

    // Bump policy revision BEFORE first config settles -> tests policy-revision refetch AND latest-request-wins!
    await act(async () => {
      usePolicyStore.setState({ revision: 2 });
    });
    assert.equal(configCallCount, 2);
    assert.equal(listCallCount, 2);

    // Resolve NEWER (rev 2) config first: policy blocks remote models, bridge not ready
    await act(async () => {
      configResolvers[1]({
        ok: true,
        platformSupported: true,
        bridgeReady: false,
        bridgeMissing: ["pk-suite"],
        ompkRestrictedAvailable: true,
        ompkSidecarReady: true,
        ompkPlanAllowed: false,
        ompkPlanReason: "policy_remote_model_blocked",
      });
    });

    // Resolve STALE (rev 1) config second with allowed=true -> IGNORED (latest-request-wins)
    await act(async () => {
      configResolvers[0]({
        ok: true,
        platformSupported: true,
        bridgeReady: true,
        bridgeMissing: [],
        ompkRestrictedAvailable: true,
        ompkSidecarReady: true,
        ompkPlanAllowed: true,
        ompkPlanReason: null,
      });
    });

    assert.match(container.textContent, /Blocked by organization policy/);
    assert.match(
      container.textContent,
      /Local desktop action bridge is not ready \(missing: pk-suite\)/
    );
    // Persisted preferences are preserved (never auto-switched)
    assert.equal(useSettingsStore.getState().localDesktopActionPlanner, "ompk-restricted");
    assert.equal(useSettingsStore.getState().localDesktopActionOmpkModel, "openai/removed-key");

    const ompkPlannerOption = container.querySelector('option[value="ompk-restricted"]');
    assert.ok(ompkPlannerOption);
    assert.equal(ompkPlannerOption.disabled, true);

    // Bridge-not-ready warning also shows when using openwhispr-config planner
    await act(async () => {
      useSettingsStore.setState({ localDesktopActionPlanner: "openwhispr-config" });
    });
    assert.equal(configCallCount, 3);
    await act(async () => {
      configResolvers[2]({
        ok: true,
        platformSupported: true,
        bridgeReady: false,
        bridgeMissing: ["pk-suite"],
        ompkRestrictedAvailable: true,
        ompkSidecarReady: true,
        ompkPlanAllowed: true,
        ompkPlanReason: null,
      });
    });
    assert.match(
      container.textContent,
      /Local desktop action bridge is not ready \(missing: pk-suite\)/
    );

    // Re-enter ompk-restricted picker and resolve with mixed compatible + incompatible rows
    await act(async () => {
      useSettingsStore.setState({ localDesktopActionPlanner: "ompk-restricted" });
    });
    assert.equal(configCallCount, 4);
    assert.equal(listCallCount, 3);

    await act(async () => {
      configResolvers[3]({
        ok: true,
        platformSupported: true,
        bridgeReady: true,
        bridgeMissing: [],
        ompkRestrictedAvailable: true,
        ompkSidecarReady: true,
        ompkPlanAllowed: true,
        ompkPlanReason: null,
      });
      listResolvers[2].resolve({
        ok: true,
        models: [
          {
            key: "anthropic/claude-no-tools",
            provider: "anthropic",
            id: "claude-no-tools",
            name: "Claude No Tools",
            reasoning: false,
            contextWindow: 100000,
            unavailableReason: "no_native_tools",
          },
          {
            key: "meta-muse-code/muse-1",
            provider: "meta-muse-code",
            id: "muse-1",
            name: "Muse 1",
            reasoning: true,
            contextWindow: 128000,
            unavailableReason: "unsupported_adapter",
          },
          {
            key: "anthropic/claude-sonnet-4-5",
            provider: "anthropic",
            id: "claude-sonnet-4-5",
            name: "Claude Sonnet 4.5",
            reasoning: true,
            contextWindow: 200000,
            unavailableReason: null,
          },
        ],
      });
    });

    const modelSelect = container.querySelector('select[aria-label="OMPK model"]');
    assert.ok(modelSelect);
    const options = [...modelSelect.querySelectorAll("option")];

    const blankOpt = options.find((o) => o.value === "");
    assert.ok(blankOpt);
    assert.equal(blankOpt.textContent, "First compatible OMPK model");

    const absentOpt = options.find((o) => o.value === "openai/removed-key");
    assert.ok(absentOpt);
    assert.equal(absentOpt.disabled, true);
    assert.match(absentOpt.textContent, /\(unavailable\)/);

    const noToolsOpt = options.find((o) => o.value === "anthropic/claude-no-tools");
    assert.ok(noToolsOpt);
    assert.equal(noToolsOpt.disabled, true);
    assert.match(noToolsOpt.textContent, /does not support native tool calling/);

    const museOpt = options.find((o) => o.value === "meta-muse-code/muse-1");
    assert.ok(museOpt);
    assert.equal(museOpt.disabled, true);
    assert.match(museOpt.textContent, /unsupported adapter/);

    const eligibleOpt = options.find((o) => o.value === "anthropic/claude-sonnet-4-5");
    assert.ok(eligibleOpt);
    assert.equal(eligibleOpt.disabled, false);

    // Click Refresh button -> re-fetches BOTH config and refresh=true models
    const refreshBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Refresh"
    );
    assert.ok(refreshBtn);
    await act(async () => {
      refreshBtn.click();
    });
    assert.equal(configCallCount, 5);
    assert.equal(listCallCount, 4);
    assert.deepEqual(listResolvers[3].payload, { refresh: true });

    // Resolve refresh with ONLY incompatible rows -> shows "No compatible OMPK models found"
    await act(async () => {
      configResolvers[4]({
        ok: true,
        platformSupported: true,
        bridgeReady: true,
        bridgeMissing: [],
        ompkRestrictedAvailable: true,
        ompkSidecarReady: true,
        ompkPlanAllowed: true,
        ompkPlanReason: null,
      });
      listResolvers[3].resolve({
        ok: true,
        models: [
          {
            key: "meta-muse-code/muse-1",
            provider: "meta-muse-code",
            id: "muse-1",
            name: "Muse 1",
            reasoning: false,
            contextWindow: null,
            unavailableReason: "unsupported_adapter",
          },
        ],
      });
    });
    assert.match(container.textContent, /No compatible OMPK models found/);
    assert.doesNotMatch(container.textContent, /No authenticated OMPK models found/);

    // Saved stale key still preserved throughout
    assert.equal(useSettingsStore.getState().localDesktopActionOmpkModel, "openai/removed-key");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
