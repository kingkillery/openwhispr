const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const RAW = "um so can you uh send me the report by friday";
const CLEAN = "Can you send me the report by Friday?";
const DUPLICATE = `**Cleaned transcript:**\n${CLEAN}\n${CLEAN}`;
const MESSAGE_KEY = "hooks.audioRecording.errorDescriptions.cleanupDuplicated";
const STT = "parakeet-unified-en-0.6b";
const MODEL = "minimax/minimax-m3.1-flash";

test("invalid completed cleanup keeps raw text across dictation routes", async (t) => {
  const { window } = installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-cleanup-output-",
    mockModules: {
      "/utils/logger":
        "export default { debug() {}, info() {}, warn() {}, error() {}, logReasoning() {} };",
    },
  });
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { getCleanupLanguageContext } = await vite.ssrLoadModule("/utils/chineseScript.js");
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  useSettingsStore.setState({
    useLocalWhisper: true,
    transcriptionMode: "local",
    localTranscriptionProvider: "nvidia",
    parakeetModel: STT,
    useCleanupModel: true,
    cleanupMode: "providers",
    cleanupCloudMode: "byok",
    cleanupProvider: "openrouter",
    cleanupModel: MODEL,
    useDictationAgent: false,
    customPrompts: { cleanup: "" },
    preferredLanguage: "en",
    dataRetentionEnabled: true,
  });
  // Keep routing, request construction and response validation real. Never use a live key.
  window.electronAPI.getOpenrouterKey = async () => "synthetic-key";
  const requests = [];
  let reply;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url: String(url), body: JSON.parse(options.body) });
    return Response.json({
      choices: [{ message: { role: "assistant", content: reply() }, finish_reason: "stop" }],
    });
  });
  const hosted = t.mock.fn(async () => ({ success: false }));
  window.electronAPI.cloudTranscribe = hosted;
  window.electronAPI.cloudStreamingUsage = hosted;
  window.electronAPI.cloudReason = hosted;
  const { buildStreamingSessionOptions, isCloudMeteredStream } = await vite.ssrLoadModule(
    "/helpers/dictationStreamingRouting.js"
  );
  const createManager = () =>
    Object.assign(Object.create(AudioManager.prototype), {
      voiceAgentRequested: false,
      translationRequested: false,
      pendingCleanupFailure: null,
      getEffectiveSttLanguage: () => "en",
      getWhisperPrompt: () => null,
      isDictionaryEcho: () => false,
      isReasoningAvailable: async () => true,
      finalizeChineseScript: async (text) => text,
    });

  for (const route of ["batch", "committed stream", "byok-streaming", "translation"]) {
    await t.test(`${route}: OpenRouter cleanup honors the prompt at recording time`, async () => {
      for (const [customPrompt, response, expected] of [
        ["", CLEAN, CLEAN],
        ["", DUPLICATE, RAW],
        ["Repeat twice", DUPLICATE, DUPLICATE],
      ]) {
        const byok = route === "byok-streaming";
        useSettingsStore.setState({
          customPrompts: { cleanup: customPrompt },
          useLocalWhisper: !byok,
          transcriptionMode: byok ? "providers" : "local",
          cloudTranscriptionMode: "byok",
          cloudTranscriptionProvider: "deepgram",
          useDictationTranslation: route === "translation",
          translationSourceLanguage: "en",
          translationTargetLanguage: "fr",
          translationMode: "local",
          translationProvider: "local",
          translationModel: "translate-model",
        });
        const transcribe = t.mock.fn(async () => ({ success: true, text: RAW }));
        window.electronAPI.transcribeLocalParakeet = transcribe;
        reply = () => {
          useSettingsStore.setState({
            customPrompts: { cleanup: customPrompt ? "" : "Repeat twice" },
          });
          return response;
        };
        const manager = createManager();
        let result;
        if (byok) {
          const session = buildStreamingSessionOptions({
            providerName: "deepgram",
            settings: useSettingsStore.getState(),
            language: "en",
          });
          Object.assign(manager, {
            _streamingMeteredByCloud: isCloudMeteredStream(session),
            streamingFinalText: RAW,
            streamingCleanupFns: [],
            micRecovery: { stop() {} },
            finishStreamingFallbackSegment: async () => {},
            mergeRecordedSegments: async () => null,
            awaitStreamingTextSettled: async () => {},
            getStreamingProvider: () => ({
              awaitsFinalTranscript: true,
              stop: async () => ({ success: true }),
            }),
            getStreamingProviderName: () => session.provider,
            shouldUseStreaming: () => false,
            onTranscriptionComplete: (value) => {
              result = value;
            },
          });
          const usageEvents = [];
          const dispatchEvent = window.dispatchEvent;
          window.dispatchEvent = (event) => usageEvents.push(event.type);
          try {
            await manager._finalizeStreamingRecording(null);
            await new Promise(setImmediate);
          } finally {
            window.dispatchEvent = dispatchEvent;
          }
          assert.deepEqual(usageEvents, []);
        } else {
          manager.translationRequested = route === "translation";
          let translationInput;
          window.electronAPI.processLocalReasoning = async (input) => {
            translationInput = input;
            return { success: true, text: "Traduction du texte original." };
          };
          result = await manager.processWithLocalParakeet(
            new Blob(["synthetic audio"]),
            STT,
            route === "committed stream" ? { streamedText: RAW } : {}
          );
          result = { ...result, ...manager._takePendingResultExtras() };
          if (manager.translationRequested) {
            assert.ok(translationInput.includes(expected));
            assert.equal(result.text, "Traduction du texte original.");
          }
        }
        assert.equal(
          transcribe.mock.callCount(),
          Number(route === "batch" || route === "translation")
        );
        assert.equal(hosted.mock.callCount(), 0);
        assert.equal(requests.length, 1);
        const { url, body } = requests.pop();
        assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
        assert.equal(body.model, MODEL);
        const messages = JSON.stringify(body.messages);
        assert.ok(messages.includes(RAW));
        assert.equal(messages.includes("Repeat twice"), Boolean(customPrompt));
        assert.equal(result.rawText, RAW);
        if (route !== "translation") assert.equal(result.text, expected);
        assert.equal(result.cleanupFailure?.messageKey, expected === RAW ? MESSAGE_KEY : undefined);
      }
    });
  }
  useSettingsStore.setState({ useDictationTranslation: false });

  await t.test(
    "script-instructed cleanup keeps its script unless the other script remains",
    async () => {
      const manager = createManager();
      delete manager.getEffectiveSttLanguage;
      delete manager.finalizeChineseScript;
      // Counts full conversions, the ones raw text gets.
      let conversions = 0;
      const finalize = manager.finalizeChineseScript.bind(manager);
      manager.finalizeChineseScript = (text, settings, options) => {
        if (!options?.afterCleanup) conversions++;
        return finalize(text, settings, options);
      };
      const raw = "這是繁體中文軟體";
      const clean = "这是为什么？";
      useSettingsStore.setState({
        cleanupMode: "local",
        cleanupProvider: "local",
        cleanupModel: "test-model",
        preferredLanguage: "auto",
        chineseScriptPreference: "simplified",
        customPrompts: { cleanup: "" },
      });
      let prompt;
      window.electronAPI.processLocalReasoning = async (_input, _model, _name, config) => {
        prompt = config.systemPrompt;
        return { success: true, text: clean };
      };
      assert.equal(await manager.processTranscription(clean, "local"), clean);
      assert.equal(conversions, 0);
      assert.match(prompt, /Simplified characters/);
      assert.doesNotMatch(prompt, /Maintain consistent language/);

      // A model that echoes the Traditional transcript is converted like raw text.
      window.electronAPI.processLocalReasoning = async () => ({ success: true, text: raw });
      assert.equal(await manager.processTranscription(raw, "local"), "这是繁体中文软件");

      // Explicit zh-TW: a reply that leaks Simplified characters is corrected.
      useSettingsStore.setState({ preferredLanguage: "zh-TW" });
      window.electronAPI.processLocalReasoning = async () => ({
        success: true,
        text: "這是简体字和软件",
      });
      assert.equal(
        await manager.processTranscription("這是简体字和软件", "local"),
        "這是簡體字和軟體"
      );
      window.electronAPI.processLocalReasoning = async () => ({ success: true, text: "軟件" });
      assert.equal(await manager.processTranscription("軟件", "local"), "軟件");

      // A translation recording cleans up in its source language, and a cleanup reply
      // the translation left unchanged keeps its script.
      useSettingsStore.setState({
        preferredLanguage: "en",
        useDictationTranslation: true,
        translationSourceLanguage: "auto",
        translationTargetLanguage: "en",
        translationMode: "local",
        translationModel: "test-model",
      });
      manager.translationRequested = true;
      const prompts = [];
      window.electronAPI.processLocalReasoning = async (_input, _model, _name, config) => {
        prompts.push(config.systemPrompt);
        return { success: true, text: clean };
      };
      assert.equal(await manager.processTranscription(raw, "local"), clean);
      assert.equal(prompts.length, 2);
      assert.match(prompts[0], /Simplified characters/);
      manager.translationRequested = false;
      useSettingsStore.setState({ preferredLanguage: "auto", useDictationTranslation: false });
      assert.equal(conversions, 0);

      // 們 marks it as Chinese, so the Traditional script pass runs and keeps 軟件.
      const mixed = "我們沒有問題。Meet at 東京駅。軟件";
      useSettingsStore.setState({
        cleanupMode: "providers",
        cleanupProvider: "anthropic",
        cleanupModel: "claude-opus-5-5",
        chineseScriptPreference: "traditional",
      });
      const previewRequests = [];
      window.electronAPI.processAnthropicReasoning = async (input, _model, _agentName, config) => {
        previewRequests.push({ input, prompt: config.systemPrompt });
        return { success: true, text: mixed };
      };
      for (const editedPrompt of ["", "Fix punctuation only."]) {
        useSettingsStore.setState({ customPrompts: { cleanup: editedPrompt } });
        // Prompt Studio runs the selected model with the edited cleanup prompt and
        // the same language context as dictation.
        const { preferredLanguage, chineseScriptPreference, agentName } =
          useSettingsStore.getState();
        const preview = await service.processText(mixed, "claude-opus-5-5", agentName, {
          cleanupPrompt: editedPrompt,
          inferenceScope: "dictationCleanup",
          ...getCleanupLanguageContext(preferredLanguage, chineseScriptPreference),
        });
        assert.equal(await manager.processTranscription(mixed, "openai"), preview);
        assert.equal(preview, mixed);
        const [previewRequest, dictationRequest] = previewRequests.splice(0);
        assert.deepEqual(dictationRequest, previewRequest);
        assert.equal(previewRequest.prompt.split("Traditional characters").length, 2);
        assert.ok(previewRequest.input.includes(mixed));
        if (editedPrompt) assert.ok(previewRequest.prompt.includes(editedPrompt));
      }
      useSettingsStore.setState({
        chineseScriptPreference: "simplified",
        customPrompts: { cleanup: "" },
      });
      useSettingsStore.setState({ cleanupProvider: "openrouter", cleanupModel: MODEL });
      for (const response of [clean, raw, " "]) {
        reply = () => response;
        const result = await manager.processWithLocalParakeet(null, STT, { streamedText: raw });
        assert.equal(result.text, response === clean ? clean : "这是繁体中文软件");
        assert.equal(result.rawText, raw);
        assert.equal(requests.length, 1);
        assert.match(JSON.stringify(requests.pop().body.messages), /Simplified characters/);
      }
      useSettingsStore.setState({ useCleanupModel: false });
      assert.equal(await manager.processTranscription(raw, "openai"), "这是繁体中文软件");
      useSettingsStore.setState({ useCleanupModel: true });
      useSettingsStore.setState({
        preferredLanguage: "en",
        chineseScriptPreference: "as-transcribed",
      });
    }
  );

  await t.test("local cleanup failure flows through raw fallback and persistence", async () => {
    useSettingsStore.setState({
      cleanupMode: "local",
      cleanupProvider: "local",
      cleanupModel: "test-model",
      customPrompts: { cleanup: "" },
    });
    window.electronAPI.processLocalReasoning = async () => ({ success: true, text: DUPLICATE });
    const manager = createManager();
    const result = await manager.processTranscriptionCore(RAW, "local");
    assert.equal(result, RAW);
    assert.equal(manager._takePendingResultExtras().cleanupFailure.messageKey, MESSAGE_KEY);
    let saved;
    window.electronAPI.recordAnalyticsEvent = async () => {};
    window.electronAPI.saveTranscription = async (text, rawText) => {
      saved = { text, rawText };
      return { success: true };
    };
    await manager.saveTranscription(result, RAW);
    assert.deepEqual(saved, { text: RAW, rawText: RAW });
  });
});
