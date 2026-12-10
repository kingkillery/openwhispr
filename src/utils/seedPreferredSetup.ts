const SEED_MARKER = "_pkPreferredSetupSeeded_v4_msi1_voice";

const MSI_STT_BASE_URL = "http://100.93.214.66:8082/v1";
const MSI_STT_MODEL = "large-v3-turbo";

/**
 * One-time local bootstrap so installed OpenWhispr:
 *  - Routes Speech-to-Text (Transcription) to msi-1's RTX 4060 GPU server
 *    (faster-whisper large-v3-turbo @ http://100.93.214.66:8082/v1)
 *  - Restores Cleanup, Dictation Assistant, Chat Assistant, and Note Formatting
 *    to the prior OpenRouter (minimax/minimax-m3.1-flash) setup instead of Qwen3-Coder.
 * Subsequent edits in Settings persist normally because SEED_MARKER prevents re-overwriting.
 */
if (typeof window !== "undefined" && typeof window.localStorage !== "undefined") {
  try {
    if (!window.localStorage.getItem(SEED_MARKER)) {
      const defaults: Record<string, string> = {
        // A) Speech-to-Text -> msi-1 Tailnet GPU Whisper Turbo (OpenAI-compatible)
        useLocalWhisper: "false",
        cloudTranscriptionMode: "byok",
        cloudTranscriptionProvider: "custom",
        cloudTranscriptionBaseUrl: MSI_STT_BASE_URL,
        cloudTranscriptionModel: MSI_STT_MODEL,

        // B) Cleanup -> prior OpenRouter setup (not Qwen3-Coder)
        useCleanupModel: "true",
        useReasoningModel: "true",
        cleanupMode: "cloud",
        cleanupCloudMode: "byok",
        cleanupProvider: "openrouter",
        cleanupCloudBaseUrl: "",
        cleanupModel: "minimax/minimax-m3.1-flash",
        cloudReasoningBaseUrl: "",
        reasoningProvider: "openrouter",
        reasoningModel: "minimax/minimax-m3.1-flash",

        // C) Dictation Assistant -> prior OpenRouter setup
        useDictationAgent: "true",
        dictationAgentMode: "cloud",
        dictationAgentCloudMode: "byok",
        dictationAgentProvider: "openrouter",
        dictationAgentCloudBaseUrl: "",
        dictationAgentModel: "minimax/minimax-m3.1-flash",

        // D) Chat Assistant -> prior OpenRouter setup
        chatAgentMode: "cloud",
        chatAgentCloudMode: "byok",
        chatAgentProvider: "openrouter",
        chatAgentCloudBaseUrl: "",
        chatAgentModel: "minimax/minimax-m3.1-flash",

        // E) Note Formatting -> prior OpenRouter setup
        noteFormattingMode: "cloud",
        noteFormattingCloudMode: "byok",
        noteFormattingProvider: "openrouter",
        noteFormattingCloudBaseUrl: "",
        noteFormattingModel: "minimax/minimax-m3.1-flash",

        [SEED_MARKER]: "true",
      };

      for (const [k, v] of Object.entries(defaults)) {
        window.localStorage.setItem(k, v);
      }
    }
  } catch {
    // Ignore storage errors during SSR/non-browser loads
  }
}
