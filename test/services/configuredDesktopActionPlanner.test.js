import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONFIGURED_PLANNER_JSON_INSTRUCTION,
  CONFIGURED_PLANNER_RESPONSE_SCHEMA,
  SHARED_PLANNER_INSTRUCTION,
  formatDesktopActionOutcome,
  formatShortActionId,
  getConfiguredDesktopPlannerPrompt,
  getConfiguredPlannerIdentity,
  isConfiguredModelRetired,
  planConfiguredDesktopAction,
} from "../../src/services/desktopActionPlanner.ts";
import {
  isRequestCancelled,
  requestSignal,
} from "../../src/services/ai/requestCancellation.ts";
import { usePolicyStore } from "../../src/stores/policyStore.ts";
import { useSettingsStore } from "../../src/stores/settingsStore.ts";
import {
  bundledRegistryData,
  getRegistryVersion,
  replaceRegistryData,
} from "../../src/models/registryData.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLANNER_SOURCE_PATH = path.resolve(
  __dirname,
  "../../src/services/desktopActionPlanner.ts"
);

const INITIAL_POLICY_STATE = { ...usePolicyStore.getState() };
const INITIAL_SETTINGS_STATE = { ...useSettingsStore.getState() };

afterEach(() => {
  usePolicyStore.setState(INITIAL_POLICY_STATE, true);
  useSettingsStore.setState(INITIAL_SETTINGS_STATE);
});

function makeSettings(overrides = {}) {
  return {
    isSignedIn: false,
    useDictationAgent: true,
    dictationAgentMode: "providers",
    dictationAgentCloudMode: "byok",
    dictationAgentProvider: "openai",
    dictationAgentModel: "gpt-6-astra",
    dictationAgentCloudBaseUrl: "",
    dictationAgentRemoteUrl: "",
    dictationAgentCustomApiKey: "",
    dictationAgentDisableThinking: true,
    dictationAgentReasoningEffort: "",
    enterpriseSetupMode: "managed",
    policyBlockedLocalScopes: [],
    // Populate chat and cleanup scopes with distinct values to prove they are never used.
    useCleanupModel: true,
    cleanupMode: "providers",
    cleanupProvider: "anthropic",
    cleanupModel: "claude-fable-5-1",
    chatAgentMode: "providers",
    chatAgentProvider: "gemini",
    chatAgentModel: "gemini-3.8-flash",
    ...overrides,
  };
}

function makeManagedPolicy(overrides = {}) {
  return {
    status: "managed",
    managed: true,
    deviceReady: true,
    deviceManaged: false,
    localOnly: false,
    requireSignIn: false,
    appVersion: "1.11.1",
    policy: {
      version: 1,
      transcription: {
        allowedModes: ["local", "providers", "openwhispr"],
        allowedByokProviders: ["openai"],
      },
      llm: {
        allowedModes: ["local", "providers", "openwhispr", "self-hosted", "enterprise"],
        allowedByokProviders: ["openai", "anthropic", "custom"],
        allowedEnterpriseProviders: ["bedrock"],
      },
      features: {
        agentEnabled: true,
        webSearchEnabled: true,
        screenContextEnabled: true,
        connectorsEnabled: true,
      },
      sharing: { externalLinkSharing: "allowed" },
      dataRetention: {
        audioRetentionMaxDays: null,
        localHistoryMode: "user_choice",
        cloudBackupAllowed: true,
      },
      minAppVersion: null,
      ...overrides.policy,
    },
    ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== "policy")),
  };
}

function makeDeps(settingsOverrides = {}, depOverrides = {}) {
  const calls = [];
  const settings = makeSettings(settingsOverrides);
  const deps = {
    getSettings: () => settings,
    getPolicyState: () => ({ status: "unmanaged", policy: null, appVersion: "1.11.1" }),
    getManagedResolution: () => ({ kind: "manual" }),
    refreshManagedIdentity: () => undefined,
    subscribePolicy: () => () => {},
    processText: async (text, model, agentName, config) => {
      calls.push({ text, model, agentName, config });
      return JSON.stringify({
        proposal: { kind: "device_status", device: "pk" },
      });
    },
    ...depOverrides,
  };
  return { deps, calls, settings };
}

describe("configured desktop action planner", () => {
  it("plans 'Check desktop status' into one validated device_status proposal with required config", async () => {
    const { deps, calls } = makeDeps({
      isSignedIn: false,
      dictationAgentMode: "providers",
      dictationAgentProvider: "openai",
      dictationAgentModel: "gpt-6-astra",
    });

    const signal = new AbortController().signal;
    const result = await planConfiguredDesktopAction("Check desktop status", signal, deps);

    assert.deepEqual(result, {
      ok: true,
      proposal: { kind: "device_status", device: "pk" },
    });
    assert.equal(calls.length, 1);

    const [call] = calls;
    assert.equal(call.text, JSON.stringify({ user_request: "Check desktop status" }));
    assert.equal(call.model, "gpt-6-astra");
    assert.equal(call.agentName, null);
    assert.equal(call.config.provider, "openai");
    assert.equal(call.config.inferenceScope, "dictationAgent");
    assert.equal(call.config.requiresAgent, true);
    assert.equal(call.config.requireCompleteOutput, true);
    assert.equal(call.config.temperature, 0);
    assert.equal(call.config.maxTokens, 4096);
    assert.equal(typeof call.config.requestId, "string");
    assert.ok(call.config.requestId.length > 0);
    assert.equal(call.config.responseFormat, undefined);
    assert.equal(call.config.screenContext, undefined);
    assert.equal(call.config.toneStyle, undefined);

    const prompt = call.config.systemPrompt;
    assert.equal(prompt, getConfiguredDesktopPlannerPrompt());
    assert.ok(prompt.includes(SHARED_PLANNER_INSTRUCTION));
    assert.ok(prompt.includes(CONFIGURED_PLANNER_JSON_INSTRUCTION));
    assert.ok(prompt.includes('{"kind":"open_page","page":"agent_board"}'));
    assert.ok(prompt.includes('{"kind":"device_status","device":"pk"}'));
    assert.ok(prompt.includes('{"kind":"paste_here","text":"<exact text>"}'));
    assert.ok(prompt.includes('{"kind":"terminal_recipe","recipe":"openwhispr_git_status"}'));
    assert.ok(!prompt.includes("use tool `pk_desktop_action`"));
  });

  it("returns message-only result for unsupported or ambiguous requests", async () => {
    for (const raw of [
      '{"message":"Which Notepad window did you mean?"}',
      '  {"message":"  Deleting files is not a supported desktop action.  "}  ',
    ]) {
      let callCount = 0;
      const { deps } = makeDeps(
        {},
        {
          processText: async () => {
            callCount += 1;
            return raw;
          },
        }
      );
      const res = await planConfiguredDesktopAction(
        "Delete temporary files",
        new AbortController().signal,
        deps
      );
      assert.equal(callCount, 1);
      assert.equal(res.ok, true);
      assert.equal(res.proposal, null);
      assert.equal(typeof res.message, "string");
      assert.ok(res.message.length > 0);
      assert.equal(res.message, res.message.trim());
    }
  });

  it("rejects malformed, fenced, multi-key, array, and invalid-intent responses without replay", async () => {
    const badOutputs = [
      ["invalid JSON", '{"proposal":'],
      [
        "fenced JSON",
        '```json\n{"proposal":{"kind":"device_status","device":"pk"}}\n```',
      ],
      [
        "leading prose",
        'Here is the action: {"proposal":{"kind":"device_status","device":"pk"}}',
      ],
      [
        "trailing prose",
        '{"proposal":{"kind":"device_status","device":"pk"}} Let me know if needed.',
      ],
      [
        "both proposal and message keys",
        '{"proposal":{"kind":"device_status","device":"pk"},"message":"Checking status"}',
      ],
      [
        "duplicate proposal keys",
        '{"proposal":{"kind":"device_status","device":"pk"},"proposal":{"kind":"open_page","page":"agent_board"}}',
      ],
      ["empty message", '{"message":""}'],
      ["whitespace-only message", '{"message":"   \\n\\t  "}'],
      [
        "extra top-level field",
        '{"proposal":{"kind":"device_status","device":"pk"},"confidence":0.99}',
      ],
      [
        "extra field inside proposal",
        '{"proposal":{"kind":"device_status","device":"pk","extra":true}}',
      ],
      [
        "top-level array",
        '[{"proposal":{"kind":"device_status","device":"pk"}}]',
      ],
      [
        "multiple proposals array in proposal",
        '{"proposal":[{"kind":"device_status","device":"pk"},{"kind":"open_page","page":"agent_board"}]}',
      ],
      [
        "phase injection in proposal",
        '{"proposal":{"kind":"device_status","device":"pk","phase":"execute"}}',
      ],
      [
        "unsupported catalog target",
        '{"proposal":{"kind":"device_status","device":"other"}}',
      ],
    ];

    for (const [label, output] of badOutputs) {
      let callCount = 0;
      const { deps } = makeDeps(
        {},
        {
          processText: async () => {
            callCount += 1;
            return output;
          },
        }
      );

      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );

      assert.equal(callCount, 1, `Expected single call without retry for: ${label}`);
      assert.equal(res.ok, false, `Expected failure for: ${label}`);
      assert.equal(res.code, "invalid_planner_response", `Wrong code for: ${label}`);
    }
  });

  it("refuses signed-out hosted OpenWhispr Cloud mode before inference with zero processText calls", async () => {
    const { deps, calls } = makeDeps({
      isSignedIn: false,
      dictationAgentMode: "openwhispr",
      dictationAgentCloudMode: "openwhispr",
      dictationAgentProvider: "",
      dictationAgentModel: "",
    });

    const res = await planConfiguredDesktopAction(
      "Check desktop status",
      new AbortController().signal,
      deps
    );

    assert.equal(calls.length, 0);
    assert.equal(res.ok, false);
    assert.equal(res.code, "configured_model_unavailable");
    assert.equal(getConfiguredPlannerIdentity(deps.getSettings()), null);
  });

  it("supports bundled local, BYOK, custom BYOK, and self-hosted endpoints while signed out", async () => {
    // 1. Bundled local model (passes json_object responseFormat + schema)
    {
      const { deps, calls, settings } = makeDeps({
        isSignedIn: false,
        dictationAgentMode: "local",
        dictationAgentProvider: "qwen",
        dictationAgentModel: "qwen3.5-9b-q4_k_m",
      });
      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.deepEqual(res, {
        ok: true,
        proposal: { kind: "device_status", device: "pk" },
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].config.provider, "local");
      assert.equal(calls[0].model, "qwen3.5-9b-q4_k_m");
      assert.equal(calls[0].config.disableThinking, true);
      assert.deepEqual(calls[0].config.responseFormat, {
        type: "json_object",
        schema: CONFIGURED_PLANNER_RESPONSE_SCHEMA,
      });
      assert.deepEqual(getConfiguredPlannerIdentity(settings), {
        mode: "local",
        provider: "local",
        model: "qwen3.5-9b-q4_k_m",
        endpoint: "",
      });
    }

    // 2. Custom BYOK OpenAI-compatible endpoint (signed out, forwards baseUrl + customApiKey)
    {
      const { deps, calls, settings } = makeDeps({
        isSignedIn: false,
        dictationAgentMode: "providers",
        dictationAgentProvider: "custom",
        dictationAgentModel: "qwen2.5-coder",
        dictationAgentCloudBaseUrl: "https://llm.internal.example/v1",
        dictationAgentCustomApiKey: "sk-custom-secret-value",
      });
      const res = await planConfiguredDesktopAction(
        "Open Agent Board",
        new AbortController().signal,
        {
          ...deps,
          processText: async (text, model, agentName, config) => {
            calls.push({ text, model, agentName, config });
            return '{"proposal":{"kind":"open_page","page":"agent_board"}}';
          },
        }
      );
      assert.deepEqual(res, {
        ok: true,
        proposal: { kind: "open_page", page: "agent_board" },
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].config.provider, "custom");
      assert.equal(calls[0].config.baseUrl, "https://llm.internal.example/v1");
      assert.equal(calls[0].config.customApiKey, "sk-custom-secret-value");
      assert.equal(calls[0].config.responseFormat, undefined);

      const identity = getConfiguredPlannerIdentity(settings);
      assert.deepEqual(identity, {
        mode: "providers",
        provider: "custom",
        model: "qwen2.5-coder",
        endpoint: "https://llm.internal.example/v1",
      });
      assert.ok(!JSON.stringify(identity).includes("sk-custom-secret-value"));
    }

    // 3. Self-hosted LAN endpoint (signed out, explicit provider "lan", no model required)
    {
      const { deps, calls, settings } = makeDeps({
        isSignedIn: false,
        dictationAgentMode: "self-hosted",
        dictationAgentProvider: "",
        dictationAgentModel: "",
        dictationAgentRemoteUrl: "http://127.0.0.1:8080/v1",
        dictationAgentCustomApiKey: "lan-secret-token",
      });
      const res = await planConfiguredDesktopAction(
        "Run project status check",
        new AbortController().signal,
        {
          ...deps,
          processText: async (text, model, agentName, config) => {
            calls.push({ text, model, agentName, config });
            return '{"proposal":{"kind":"terminal_recipe","recipe":"openwhispr_git_status"}}';
          },
        }
      );
      assert.deepEqual(res, {
        ok: true,
        proposal: { kind: "terminal_recipe", recipe: "openwhispr_git_status" },
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].config.provider, "lan");
      assert.equal(calls[0].config.lanUrl, "http://127.0.0.1:8080/v1");
      assert.equal(calls[0].config.customApiKey, "lan-secret-token");

      const identity = getConfiguredPlannerIdentity(settings);
      assert.deepEqual(identity, {
        mode: "self-hosted",
        provider: "lan",
        model: "",
        endpoint: "http://127.0.0.1:8080/v1",
      });
      assert.ok(!JSON.stringify(identity).includes("lan-secret-token"));
    }

    // 4. Missing or insecure non-LAN HTTP custom endpoint is refused before inference
    for (const badUrl of ["", "http://public-remote.example.com/v1"]) {
      const { deps, calls } = makeDeps({
        isSignedIn: false,
        dictationAgentMode: "providers",
        dictationAgentProvider: "custom",
        dictationAgentModel: "qwen2.5-coder",
        dictationAgentCloudBaseUrl: badUrl,
      });
      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.equal(calls.length, 0);
      assert.equal(res.ok, false);
      assert.equal(res.code, "configured_model_unavailable");
    }
  });

  it("refuses blocked dictationAgent policy before inference (agent disabled, disallowed provider, local scope blocked, mid-flight revoke)", async () => {
    // 1. Org policy disables agent feature
    {
      const { deps, calls } = makeDeps(
        {},
        {
          getPolicyState: () =>
            makeManagedPolicy({
              policy: {
                llm: {
                  allowedModes: ["providers"],
                  allowedByokProviders: ["openai"],
                  allowedEnterpriseProviders: [],
                },
                features: { agentEnabled: false, webSearchEnabled: false },
              },
            }),
        }
      );
      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.equal(calls.length, 0);
      assert.equal(res.ok, false);
      assert.equal(res.code, "configured_model_unavailable");
    }

    // 2. Org policy blocks selected BYOK provider
    {
      const { deps, calls } = makeDeps(
        {
          dictationAgentMode: "providers",
          dictationAgentProvider: "openai",
          dictationAgentModel: "gpt-6-astra",
        },
        {
          getPolicyState: () =>
            makeManagedPolicy({
              policy: {
                llm: {
                  allowedModes: ["providers"],
                  allowedByokProviders: ["anthropic"],
                  allowedEnterpriseProviders: [],
                },
                features: { agentEnabled: true, webSearchEnabled: true },
              },
            }),
        }
      );
      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.equal(calls.length, 0);
      assert.equal(res.ok, false);
      assert.equal(res.code, "configured_model_unavailable");
    }

    // 3. Real settingsStore + policyStore local-model allowlist block on dictationAgent scope
    {
      useSettingsStore.setState({
        useDictationAgent: true,
        isSignedIn: false,
        dictationAgentMode: "local",
        dictationAgentProvider: "llama",
        dictationAgentModel: "llama-3.2-3b-instruct-q4_k_m",
      });
      usePolicyStore.setState(
        makeManagedPolicy({
          policy: {
            llm: {
              allowedModes: ["local"],
              allowedByokProviders: [],
              allowedEnterpriseProviders: [],
              allowedLocalModels: ["qwen3.5-9b-q4_k_m"],
            },
            features: { agentEnabled: true, webSearchEnabled: false },
          },
        })
      );

      let called = false;
      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        {
          processText: async () => {
            called = true;
            return '{"proposal":{"kind":"device_status","device":"pk"}}';
          },
        }
      );
      assert.equal(called, false);
      assert.equal(res.ok, false);
      assert.equal(res.code, "configured_model_unavailable");
      assert.equal(getConfiguredPlannerIdentity(), null);
    }

    // 4. Policy revoked mid-flight cancels request and suppresses proposal
    {
      let policyAllowed = true;
      const listeners = new Set();
      const cancelledIds = [];

      const { deps } = makeDeps(
        {},
        {
          getPolicyState: () =>
            policyAllowed
              ? { status: "unmanaged", policy: null, appVersion: "1.11.1" }
              : makeManagedPolicy({
                  policy: {
                    llm: {
                      allowedModes: ["providers"],
                      allowedByokProviders: ["openai"],
                      allowedEnterpriseProviders: [],
                    },
                    features: { agentEnabled: false, webSearchEnabled: false },
                  },
                }),
          subscribePolicy: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          cancelRequest: (id) => cancelledIds.push(id),
          processText: async (_text, _model, _agent, config) => {
            policyAllowed = false;
            for (const fn of listeners) fn();
            assert.deepEqual(cancelledIds, [config.requestId]);
            return '{"proposal":{"kind":"device_status","device":"pk"}}';
          },
        }
      );

      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.equal(res.ok, false);
      assert.equal(res.code, "configured_model_unavailable");
    }
  });

  it("refuses retired models before inference instead of silently replacing them", async () => {
    for (const [provider, retiredModel] of [
      ["openai", "gpt-4.1-nano"],
      ["groq", "llama-3.3-70b-versatile"],
      ["tinfoil", "glm-5-2"],
    ]) {
      assert.equal(isConfiguredModelRetired("providers", provider, retiredModel), true);

      const { deps, calls, settings } = makeDeps({
        dictationAgentMode: "providers",
        dictationAgentProvider: provider,
        dictationAgentModel: retiredModel,
      });

      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.equal(calls.length, 0, `Expected 0 processText calls for ${provider}/${retiredModel}`);
      assert.equal(res.ok, false);
      assert.equal(res.code, "configured_model_unavailable");
      assert.equal(getConfiguredPlannerIdentity(settings), null);
    }
  });

  it("handles abort before and during inference with planner_cancelled, invoking cancel and release hooks", async () => {
    // 1. Pre-aborted signal never calls processText
    {
      const ac = new AbortController();
      ac.abort();
      let tracked = 0;
      const { deps, calls } = makeDeps(
        {},
        {
          trackRequest: () => {
            tracked += 1;
            return () => {};
          },
        }
      );
      const res = await planConfiguredDesktopAction("Check desktop status", ac.signal, deps);
      assert.equal(calls.length, 0);
      assert.equal(tracked, 0);
      assert.equal(res.ok, false);
      assert.equal(res.code, "planner_cancelled");
    }

    // 2. Abort during remote BYOK inference invokes cancelRequest + release, suppresses resolved proposal
    {
      const ac = new AbortController();
      const trackedIds = [];
      const releasedIds = [];
      const cancelledIds = [];
      const localCancelledIds = [];

      const { deps } = makeDeps(
        {
          dictationAgentMode: "providers",
          dictationAgentProvider: "openai",
          dictationAgentModel: "gpt-6-astra",
        },
        {
          trackRequest: (id) => {
            trackedIds.push(id);
            return () => releasedIds.push(id);
          },
          cancelRequest: (id) => cancelledIds.push(id),
          cancelLocalReasoning: (id) => localCancelledIds.push(id),
          processText: async (_text, _model, _agent, config) => {
            assert.deepEqual(trackedIds, [config.requestId]);
            ac.abort();
            assert.deepEqual(cancelledIds, [config.requestId]);
            // Even when underlying transport resolves with a valid proposal, abort wins.
            return '{"proposal":{"kind":"device_status","device":"pk"}}';
          },
        }
      );

      const res = await planConfiguredDesktopAction("Check desktop status", ac.signal, deps);
      assert.equal(res.ok, false);
      assert.equal(res.code, "planner_cancelled");
      assert.equal("proposal" in res, false);
      assert.equal(trackedIds.length, 1);
      assert.deepEqual(cancelledIds, trackedIds);
      assert.deepEqual(releasedIds, trackedIds);
      assert.deepEqual(localCancelledIds, []);
    }

    // 3. Abort during local inference also invokes cancelLocalReasoning and real requestCancellation state
    {
      const ac = new AbortController();
      const localCancelledIds = [];
      let seenRequestId = null;

      const { deps } = makeDeps(
        {
          dictationAgentMode: "local",
          dictationAgentProvider: "qwen",
          dictationAgentModel: "qwen3.5-9b-q4_k_m",
        },
        {
          cancelLocalReasoning: (id) => localCancelledIds.push(id),
          processText: async (_text, _model, _agent, config) => {
            seenRequestId = config.requestId;
            assert.equal(isRequestCancelled(seenRequestId), false);
            assert.ok(requestSignal(seenRequestId));
            ac.abort();
            assert.equal(isRequestCancelled(seenRequestId), true);
            throw Object.assign(new Error("Request cancelled"), { status: 499 });
          },
        }
      );

      const res = await planConfiguredDesktopAction("Check desktop status", ac.signal, deps);
      assert.equal(res.ok, false);
      assert.equal(res.code, "planner_cancelled");
      assert.ok(seenRequestId);
      assert.deepEqual(localCancelledIds, [seenRequestId]);
      // Released in finally: requestSignal entry is removed after completion.
      assert.equal(requestSignal(seenRequestId), undefined);
    }
  });

  it("never imports or falls back to chat streaming or dictation cleanup resolvers", async () => {
    const source = fs.readFileSync(PLANNER_SOURCE_PATH, "utf8");
    for (const forbidden of [
      "resolveChatStreamingInference",
      "chatIntelligence",
      "chatAgentModel",
      "chatAgentProvider",
      "cleanupModel",
      "cleanupProvider",
      "toolRegistry",
      "streamText",
    ]) {
      assert.ok(
        !source.includes(forbidden),
        `desktopActionPlanner.ts must not reference ${forbidden}`
      );
    }

    // With Voice Assistant unreachable (empty model), populated Chat and Cleanup configs are ignored.
    let resolveSpyCalls = 0;
    const { deps, calls } = makeDeps(
      {
        useDictationAgent: true,
        dictationAgentMode: "providers",
        dictationAgentProvider: "openai",
        dictationAgentModel: "",
        chatAgentMode: "providers",
        chatAgentProvider: "openai",
        chatAgentModel: "gpt-6-astra",
        useCleanupModel: true,
        cleanupMode: "providers",
        cleanupProvider: "openai",
        cleanupModel: "gpt-6-astra",
      },
      {
        resolveInference: (s, opts) => {
          resolveSpyCalls += 1;
          return {
            reachable: false,
            model: s.dictationAgentModel,
            displayProvider: "openai",
            config: { inferenceScope: "dictationAgent", provider: opts.isCloudAgent ? "openwhispr" : "openai" },
          };
        },
      }
    );

    const res = await planConfiguredDesktopAction(
      "Check desktop status",
      new AbortController().signal,
      deps
    );
    assert.equal(resolveSpyCalls, 1);
    assert.equal(calls.length, 0);
    assert.equal(res.ok, false);
    assert.equal(res.code, "configured_model_unavailable");
  });

  it("refuses disabled agent, device localOnly/requireSignIn restrictions, unavailable model status, and sanitizes planner_failed errors", async () => {
    // Disabled Voice Assistant
    {
      const { deps, calls, settings } = makeDeps({ useDictationAgent: false });
      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.equal(calls.length, 0);
      assert.equal(res.ok, false);
      assert.equal(res.code, "configured_model_unavailable");
      assert.equal(getConfiguredPlannerIdentity(settings), null);
    }

    // Device localOnly blocks remote BYOK, allows local
    {
      const { deps, calls } = makeDeps(
        {
          dictationAgentMode: "providers",
          dictationAgentProvider: "openai",
          dictationAgentModel: "gpt-6-astra",
        },
        {
          getPolicyState: () => ({
            status: "unmanaged",
            policy: null,
            appVersion: "1.11.1",
            localOnly: true,
          }),
        }
      );
      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.equal(calls.length, 0);
      assert.equal(res.ok, false);
      assert.equal(res.code, "configured_model_unavailable");
    }

    // Device requireSignIn blocks signed-out local/BYOK
    {
      const { deps, calls } = makeDeps(
        {
          isSignedIn: false,
          dictationAgentMode: "local",
          dictationAgentModel: "qwen3.5-9b-q4_k_m",
        },
        {
          getPolicyState: () => ({
            status: "unmanaged",
            policy: null,
            appVersion: "1.11.1",
            requireSignIn: true,
          }),
        }
      );
      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.equal(calls.length, 0);
      assert.equal(res.ok, false);
      assert.equal(res.code, "configured_model_unavailable");
    }

    // Undownloaded local model reported via getModelStatus
    {
      const { deps, calls } = makeDeps(
        {
          dictationAgentMode: "local",
          dictationAgentModel: "qwen3.5-9b-q4_k_m",
        },
        {
          getModelStatus: async () => ({ available: false }),
        }
      );
      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.equal(calls.length, 0);
      assert.equal(res.ok, false);
      assert.equal(res.code, "configured_model_unavailable");
    }

    // Transport failure returns planner_failed without echoing utterance
    {
      const secretUtterance = "Paste here: confidential-token-xyz";
      const { deps } = makeDeps(
        {},
        {
          processText: async () => {
            throw new Error(`Provider failed on input ${secretUtterance}`);
          },
        }
      );
      const res = await planConfiguredDesktopAction(
        secretUtterance,
        new AbortController().signal,
        deps
      );
      assert.equal(res.ok, false);
      assert.equal(res.code, "planner_failed");
      assert.ok(!res.error.includes(secretUtterance));
    }
  });

  it("never leaks refusal text, server error bodies, or escaped utterances in planner_failed errors (B1)", async () => {
    // 1. Model refusal text in error.message
    {
      const refusalLeak = 'I decline to inspect document "Q4-board-notes.docx"';
      const { deps } = makeDeps(
        {},
        {
          processText: async () => {
            throw new Error(`Model declined the request: ${refusalLeak}`);
          },
        }
      );
      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.deepEqual(res, {
        ok: false,
        code: "planner_failed",
        error: "Configured desktop action planner failed.",
      });
      assert.ok(!res.error.includes("Q4-board-notes"));
    }

    // 2. llama-server raw HTTP body in error.message
    {
      const serverBody = '{"error":{"message":"raw server token buffer secret-body-99"}}';
      const { deps } = makeDeps(
        {},
        {
          processText: async () => {
            throw new Error(`Local server HTTP 500: ${serverBody}`);
          },
        }
      );
      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.deepEqual(res, {
        ok: false,
        code: "planner_failed",
        error: "Configured desktop action planner failed.",
      });
      assert.ok(!res.error.includes("secret-body-99"));
    }

    // 3. Utterance with quotes/newlines echoed in JSON-escaped form + allowlisted code mapping
    {
      const utteranceWithQuotes = 'Paste here: first line\n"quoted-secret-payload"';
      const escapedPayload = JSON.stringify({ user_request: utteranceWithQuotes.trim() });
      const { deps } = makeDeps(
        {},
        {
          processText: async () => {
            throw new Error(`Upstream rejected payload: ${escapedPayload}`);
          },
        }
      );
      const res = await planConfiguredDesktopAction(
        `  ${utteranceWithQuotes}  `,
        new AbortController().signal,
        deps
      );
      assert.deepEqual(res, {
        ok: false,
        code: "planner_failed",
        error: "Configured desktop action planner failed.",
      });
      assert.ok(!res.error.includes("quoted-secret-payload"));

      // Allowlisted error.code maps to static message without reading error.message
      const { deps: truncDeps } = makeDeps(
        {},
        {
          processText: async () => {
            throw Object.assign(new Error(`Truncated body: ${escapedPayload}`), {
              code: "OUTPUT_TRUNCATED",
            });
          },
        }
      );
      const truncRes = await planConfiguredDesktopAction(
        utteranceWithQuotes,
        new AbortController().signal,
        truncDeps
      );
      assert.deepEqual(truncRes, {
        ok: false,
        code: "planner_failed",
        error: "Configured planner output was truncated.",
      });
    }
  });

  it("re-checks target, settings, and policy after getModelStatus before calling processText (B2)", async () => {
    // 1. Policy revoked (and even transiently toggled) while getModelStatus is pending -> 0 processText calls
    {
      let policyAllowed = true;
      const listeners = new Set();
      const { deps, calls } = makeDeps(
        {
          dictationAgentMode: "local",
          dictationAgentModel: "qwen3.5-9b-q4_k_m",
        },
        {
          getPolicyState: () =>
            policyAllowed
              ? { status: "unmanaged", policy: null, appVersion: "1.11.1" }
              : makeManagedPolicy({
                  policy: {
                    llm: {
                      allowedModes: ["local"],
                      allowedByokProviders: [],
                      allowedEnterpriseProviders: [],
                    },
                    features: { agentEnabled: false, webSearchEnabled: false },
                  },
                }),
          subscribePolicy: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          getModelStatus: async () => {
            assert.equal(listeners.size, 1, "subscribePolicy must attach before first await");
            policyAllowed = false;
            for (const fn of listeners) fn();
            return { available: true, retired: false };
          },
        }
      );

      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.equal(calls.length, 0);
      assert.equal(listeners.size, 0);
      assert.equal(res.ok, false);
      assert.equal(res.code, "configured_model_unavailable");
    }

    // 2. useDictationAgent flipped off while getModelStatus is pending -> 0 processText calls
    {
      const liveSettings = makeSettings({
        dictationAgentMode: "local",
        dictationAgentModel: "qwen3.5-9b-q4_k_m",
      });
      const { deps, calls } = makeDeps(
        {},
        {
          getSettings: () => liveSettings,
          getModelStatus: async () => {
            liveSettings.useDictationAgent = false;
            return { available: true, retired: false };
          },
        }
      );

      const res = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        deps
      );
      assert.equal(calls.length, 0);
      assert.equal(res.ok, false);
      assert.equal(res.code, "configured_model_unavailable");
    }
  });

  it("rejects non-OpenAI Gemini custom base URLs and unknown local models before inference (S1)", async () => {
    // 1. Native Gemini /v1beta rejected; Gemini OpenAI-compatible /v1beta/openai accepted
    {
      const { deps: badDeps, calls: badCalls, settings: badSettings } = makeDeps({
        dictationAgentMode: "providers",
        dictationAgentProvider: "custom",
        dictationAgentModel: "gemini-2.5-flash",
        dictationAgentCloudBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
      });
      assert.equal(getConfiguredPlannerIdentity(badSettings), null);
      const badRes = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        badDeps
      );
      assert.equal(badCalls.length, 0);
      assert.equal(badRes.ok, false);
      assert.equal(badRes.code, "configured_model_unavailable");

      const { deps: okDeps, calls: okCalls, settings: okSettings } = makeDeps({
        dictationAgentMode: "providers",
        dictationAgentProvider: "custom",
        dictationAgentModel: "gemini-2.5-flash",
        dictationAgentCloudBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      });
      assert.deepEqual(getConfiguredPlannerIdentity(okSettings), {
        mode: "providers",
        provider: "custom",
        model: "gemini-2.5-flash",
        endpoint: "https://generativelanguage.googleapis.com/v1beta/openai",
      });
      const okRes = await planConfiguredDesktopAction(
        "Check desktop status",
        new AbortController().signal,
        okDeps
      );
      assert.equal(okCalls.length, 1);
      assert.equal(okRes.ok, true);
    }

    // 2. Unknown local model (!entry in window.electronAPI.modelGetAll) is unavailable before inference
    {
      const prevWindow = globalThis.window;
      globalThis.window = {
        electronAPI: {
          modelGetAll: async () => [{ id: "qwen3.5-9b-q4_k_m", isDownloaded: true }],
        },
      };
      try {
        const { deps, calls } = makeDeps({
          dictationAgentMode: "local",
          dictationAgentModel: "nonexistent-local-gguf",
        });
        // Do not override getModelStatus so defaultGetModelStatus runs against window.electronAPI.modelGetAll
        const res = await planConfiguredDesktopAction(
          "Check desktop status",
          new AbortController().signal,
          deps
        );
        assert.equal(calls.length, 0);
        assert.equal(res.ok, false);
        assert.equal(res.code, "configured_model_unavailable");
      } finally {
        if (prevWindow === undefined) {
          delete globalThis.window;
        } else {
          globalThis.window = prevWindow;
        }
      }
    }
  });

  it("normalizes regional AWS Bedrock profile IDs when checking retired enterprise models (Nit)", async () => {
    const patchedCatalog = structuredClone(bundledRegistryData);
    const bedrock = patchedCatalog.enterpriseProviders.find((p) => p.id === "bedrock");
    assert.ok(bedrock);
    bedrock.models.push({
      id: "us.anthropic.claude-retired-fixture-v1:0",
      name: "Claude Retired Fixture",
      retired: true,
    });

    assert.equal(
      replaceRegistryData({
        data: patchedCatalog,
        manifestVersion: getRegistryVersion() + 1,
      }),
      true
    );
    try {
      for (const regionalId of [
        "eu.anthropic.claude-retired-fixture-v1:0",
        "apac.anthropic.claude-retired-fixture-v1:0",
      ]) {
        assert.equal(isConfiguredModelRetired("enterprise", "bedrock", regionalId), true);
        const { deps, calls } = makeDeps(
          {
            dictationAgentMode: "enterprise",
            enterpriseSetupMode: "manual",
            dictationAgentProvider: "bedrock",
            dictationAgentModel: regionalId,
          },
          {
            getManagedResolution: () => ({ kind: "manual" }),
          }
        );
        const res = await planConfiguredDesktopAction(
          "Check desktop status",
          new AbortController().signal,
          deps
        );
        assert.equal(calls.length, 0);
        assert.equal(res.ok, false);
        assert.equal(res.code, "configured_model_unavailable");
      }
    } finally {
      replaceRegistryData({
        data: structuredClone(bundledRegistryData),
        manifestVersion: getRegistryVersion() + 1,
      });
    }
  });

  it("matches pk-suite formatShortActionId on full UUIDs and formats not_logged/log_unknown HUD suffixes", () => {
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    assert.equal(formatShortActionId(uuid), "6655440000");
    assert.equal(formatShortActionId("act:bad/chars!abc_123-xyz"), "bc_123-xyz");

    const notLoggedText = formatDesktopActionOutcome({
      state: "verified",
      turnId: "turn-1",
      actionId: uuid,
      code: "device_status_ok",
      targetAlias: "pk",
      evidenceCode: "device_status_ok",
      boardStatus: "not_logged",
      preview: null,
      requiresApproval: false,
    });
    assert.equal(
      notLoggedText,
      "Completed on pk: device_status_ok (6655440000). [Activity not logged to Agent Board]"
    );

    const unknownText = formatDesktopActionOutcome({
      state: "verified",
      turnId: "turn-2",
      actionId: uuid,
      code: "device_status_ok",
      targetAlias: "pk",
      evidenceCode: "device_status_ok",
      boardStatus: "log_unknown",
      preview: null,
      requiresApproval: false,
    });
    assert.equal(
      unknownText,
      "Completed on pk: device_status_ok (6655440000). [Agent Board logging status unknown]"
    );
  });
});
