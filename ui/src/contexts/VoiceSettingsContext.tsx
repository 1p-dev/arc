/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState, type ReactNode } from "react";
import {
  DEFAULT_AUTO_SUBMIT_SENSITIVITY,
  isAutoSubmitSensitivity,
  type AutoSubmitSensitivity,
} from "@/lib/audio-auto-submit";

export interface VoiceSettings {
  agentId: string;
  voiceModelProvider: string;
  voiceModel: string;
  sttProvider: string;
  sttModel: string;
  sttLanguage: string;
  sttCredentialId: string;
  ttsProvider: string;
  ttsModel: string;
  ttsVoiceId: string;
  ttsInstructions: string;
  ttsSpeed: number;
  ttsCredentialId: string;
  /** Chunked streaming mode for the chat mic: emits audio every N seconds without stop/restart UX. */
  streamingEnabled: boolean;
  /** Chunk duration in seconds when streaming is enabled. */
  streamingChunkSec: number;
  /** Drop chunks whose peak RMS is below the threshold (basic VAD). */
  vadEnabled: boolean;
  /** Peak-RMS threshold in 0..1 (normalised analyser amplitude). Below this, the chunk is treated as silence. */
  vadThreshold: number;
  /** Automatically submit a voice recording after a sustained pause. */
  autoSubmitEnabled: boolean;
  /** How long Auto waits after speech before submitting. */
  autoSubmitSensitivity: AutoSubmitSensitivity;
  /** Start a new recording after a fresh assistant voice reply finishes playing. */
  continueListeningEnabled: boolean;
}

const STORAGE_KEY = "aa:voice-settings";
const DEFAULT_ELEVENLABS_VOICE_ID = "21m00Tcm4TlvDq8ikWAM";
const DEFAULT_OPENAI_VOICE_ID = "alloy";
const OPENAI_TTS_VOICES = new Set([
  "alloy", "ash", "ballad", "coral", "echo", "fable",
  "onyx", "nova", "sage", "shimmer", "verse",
]);

export const defaultVoiceSettings: VoiceSettings = {
  agentId: "main",
  voiceModelProvider: "anthropic",
  voiceModel: "claude-haiku-4-5-20251001",
  sttProvider: "elevenlabs",
  sttModel: "scribe_v2_realtime",
  sttLanguage: "en",
  sttCredentialId: "",
  ttsProvider: "elevenlabs",
  ttsModel: "eleven_flash_v2_5",
  ttsVoiceId: DEFAULT_ELEVENLABS_VOICE_ID,
  ttsInstructions: "",
  ttsSpeed: 1.0,
  ttsCredentialId: "",
  streamingEnabled: false,
  streamingChunkSec: 5,
  vadEnabled: false,
  vadThreshold: 0.05,
  autoSubmitEnabled: true,
  autoSubmitSensitivity: DEFAULT_AUTO_SUBMIT_SENSITIVITY,
  continueListeningEnabled: false,
};

// Anthropic model IDs that used to ship without a date suffix. The catalogue
// now requires the dated id, so older saved settings need an upgrade or the
// gateway responds with FailoverError: Unknown model.
const ANTHROPIC_MODEL_ID_MIGRATIONS: Record<string, string> = {
  "claude-haiku-4-5": "claude-haiku-4-5-20251001",
};

// Pipecat's OpenAI Realtime STT only accepts gpt-4o-transcribe,
// gpt-4o-mini-transcribe, and whisper-1. Anything else opens the WS but
// never emits transcripts. Migrate stored values that fall outside that set.
const OPENAI_STT_REALTIME_FALLBACK = "gpt-4o-mini-transcribe";
const OPENAI_DEPRECATED_STT_MODELS = new Set([
  "gpt-4o-mini-realtime-preview",
  "gpt-4o-realtime-preview",
  "gpt-realtime-whisper",
]);

// Reasoning models add a chain-of-thought phase that adds multi-second latency
// to the first audible token and frequently emits tool calls instead of text
// when the agent has tools registered (Coordinator, etc.). Voice needs a fast
// non-reasoning chat model. Migrate stored ids onto the project default.
const VOICE_LLM_FALLBACK_PROVIDER = "anthropic";
const VOICE_LLM_FALLBACK_MODEL = "claude-haiku-4-5-20251001";
const REASONING_LLM_MODELS = new Set([
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.5",
  "gpt-5.5-mini",
  "o1",
  "o1-mini",
  "o1-preview",
  "o3",
  "o3-mini",
  "o4-mini",
]);

function normaliseVoiceSettings(settings: VoiceSettings): VoiceSettings {
  const patched = { ...settings };

  // Migrate: voice used to be pinned to the internal `passthrough` fast-lane
  // agent (stored as the default in this browser store). Voice now routes
  // through the agent the chat is bound to; the stored agentId is only the
  // fallback for surfaces with no chat context, so a lingering passthrough
  // pin must not survive (its base prompt is suppressed — no skills, no
  // identity).
  if (!patched.agentId.trim() || patched.agentId.trim() === "passthrough") {
    patched.agentId = "main";
  }

  // An empty voiceModel is a valid choice: no per-call override, the agent's
  // own model (and its regular fallback chain) answers the call. Only
  // normalise the provider when a model is actually set.
  if (patched.voiceModel.trim() && !patched.voiceModelProvider.trim()) {
    patched.voiceModelProvider = defaultVoiceSettings.voiceModelProvider;
  }
  if (!patched.voiceModel.trim()) {
    patched.voiceModelProvider = "";
    patched.voiceModel = "";
  }
  if (patched.voiceModelProvider === "anthropic") {
    const migrated = ANTHROPIC_MODEL_ID_MIGRATIONS[patched.voiceModel.trim()];
    if (migrated) patched.voiceModel = migrated;
  }

  // Reasoning models stall voice with multi-second pre-token latency and
  // sometimes return tool calls instead of speech. Force a fast non-reasoning
  // default whenever a known reasoning id is stored.
  if (REASONING_LLM_MODELS.has(patched.voiceModel.trim())) {
    patched.voiceModelProvider = VOICE_LLM_FALLBACK_PROVIDER;
    patched.voiceModel = VOICE_LLM_FALLBACK_MODEL;
  }

  // Test-fixture model ids (e.g. claude-haiku-broken-test, used to force
  // model-fallback failures during gateway testing) must never reach a live
  // call -- a stored one fails every voice turn with "Unknown model".
  if (/broken-test/i.test(patched.voiceModel)) {
    patched.voiceModelProvider = VOICE_LLM_FALLBACK_PROVIDER;
    patched.voiceModel = VOICE_LLM_FALLBACK_MODEL;
  }

  // Force-migrate stored OpenAI STT model when empty or set to a deprecated
  // id that the realtime endpoint will reject.
  if (patched.sttProvider === "openai") {
    const current = patched.sttModel.trim();
    if (!current || OPENAI_DEPRECATED_STT_MODELS.has(current)) {
      patched.sttModel = OPENAI_STT_REALTIME_FALLBACK;
    }
  }

  if (patched.ttsProvider === "elevenlabs" && !patched.ttsVoiceId.trim()) {
    patched.ttsVoiceId = DEFAULT_ELEVENLABS_VOICE_ID;
  }

  // OpenAI TTS rejects voice IDs that aren't on its allowlist (e.g.
  // ElevenLabs voice UUIDs). Reset to a valid OpenAI voice when the user
  // switches provider without picking a new voice.
  if (patched.ttsProvider === "openai") {
    const current = patched.ttsVoiceId.trim().toLowerCase();
    if (!current || !OPENAI_TTS_VOICES.has(current)) {
      patched.ttsVoiceId = DEFAULT_OPENAI_VOICE_ID;
    } else {
      patched.ttsVoiceId = current;
    }
  }

  if (!Number.isFinite(patched.streamingChunkSec) || patched.streamingChunkSec < 1) {
    patched.streamingChunkSec = defaultVoiceSettings.streamingChunkSec;
  }

  if (!Number.isFinite(patched.vadThreshold) || patched.vadThreshold < 0 || patched.vadThreshold > 1) {
    patched.vadThreshold = defaultVoiceSettings.vadThreshold;
  }

  if (typeof patched.autoSubmitEnabled !== "boolean") {
    patched.autoSubmitEnabled = defaultVoiceSettings.autoSubmitEnabled;
  }

  if (!isAutoSubmitSensitivity(patched.autoSubmitSensitivity)) {
    patched.autoSubmitSensitivity = defaultVoiceSettings.autoSubmitSensitivity;
  }

  if (typeof patched.continueListeningEnabled !== "boolean") {
    patched.continueListeningEnabled = defaultVoiceSettings.continueListeningEnabled;
  }

  return patched;
}

function loadVoiceSettings(): VoiceSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return normaliseVoiceSettings({ ...defaultVoiceSettings, ...JSON.parse(raw) });
  } catch {
    // Ignore corrupt data.
  }
  return normaliseVoiceSettings({ ...defaultVoiceSettings });
}

function saveVoiceSettings(settings: VoiceSettings): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(normaliseVoiceSettings(settings)));
}

interface VoiceSettingsContextValue {
  settings: VoiceSettings;
  update: (patch: Partial<VoiceSettings>) => void;
  reset: () => void;
  replace: (next: VoiceSettings) => void;
}

const VoiceSettingsContext = createContext<VoiceSettingsContextValue | null>(null);

export function VoiceSettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<VoiceSettings>(loadVoiceSettings);

  function replace(next: VoiceSettings) {
    const merged = normaliseVoiceSettings({ ...defaultVoiceSettings, ...next });
    setSettings(merged);
    saveVoiceSettings(merged);
  }

  function update(patch: Partial<VoiceSettings>) {
    setSettings((prev) => {
      const next = normaliseVoiceSettings({ ...prev, ...patch });
      saveVoiceSettings(next);
      return next;
    });
  }

  function reset() {
    const next = normaliseVoiceSettings({ ...defaultVoiceSettings });
    setSettings(next);
    saveVoiceSettings(next);
  }

  return (
    <VoiceSettingsContext.Provider value={{ settings, update, reset, replace }}>
      {children}
    </VoiceSettingsContext.Provider>
  );
}

export function useVoiceSettings(): VoiceSettingsContextValue {
  const ctx = useContext(VoiceSettingsContext);
  if (!ctx) throw new Error("useVoiceSettings must be used within VoiceSettingsProvider");
  return ctx;
}
