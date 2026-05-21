/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState, type ReactNode } from "react";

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
}

const STORAGE_KEY = "aa:voice-settings";
const DEFAULT_ELEVENLABS_VOICE_ID = "21m00Tcm4TlvDq8ikWAM";

export const defaultVoiceSettings: VoiceSettings = {
  agentId: "passthrough",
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
};

// Anthropic model IDs that used to ship without a date suffix. The catalogue
// now requires the dated id, so older saved settings need an upgrade or the
// gateway responds with FailoverError: Unknown model.
const ANTHROPIC_MODEL_ID_MIGRATIONS: Record<string, string> = {
  "claude-haiku-4-5": "claude-haiku-4-5-20251001",
};

// OpenAI STT models that exist on the REST transcription API but are NOT
// accepted by wss://api.openai.com/v1/realtime (which is the only endpoint
// our voice-bot actually uses for STT). Picking one of these previously
// caused a silent "unauthorized" handshake failure. Migrate them to the
// closest realtime equivalent so the live mic stream actually works.
const OPENAI_STT_REALTIME_FALLBACK = "gpt-4o-mini-realtime-preview";
const OPENAI_BATCH_STT_MODELS = new Set([
  "gpt-4o-mini-transcribe",
  "gpt-4o-transcribe",
  "whisper-1",
]);

function normaliseVoiceSettings(settings: VoiceSettings): VoiceSettings {
  const patched = { ...settings };

  // Migrate: ensure a voice LLM model is always set.
  if (!patched.voiceModel.trim()) {
    patched.voiceModel = defaultVoiceSettings.voiceModel;
  }
  if (!patched.voiceModelProvider.trim()) {
    patched.voiceModelProvider = defaultVoiceSettings.voiceModelProvider;
  }
  if (patched.voiceModelProvider === "anthropic") {
    const migrated = ANTHROPIC_MODEL_ID_MIGRATIONS[patched.voiceModel.trim()];
    if (migrated) patched.voiceModel = migrated;
  }

  // OpenAI STT runs on the /v1/realtime websocket — batch transcription
  // models silently fail the handshake. Force-migrate the stored model
  // when the provider is openai and the stored value is empty or a
  // known batch-only id.
  if (patched.sttProvider === "openai") {
    const current = patched.sttModel.trim();
    if (!current || OPENAI_BATCH_STT_MODELS.has(current)) {
      patched.sttModel = OPENAI_STT_REALTIME_FALLBACK;
    }
  }

  if (patched.ttsProvider === "elevenlabs" && !patched.ttsVoiceId.trim()) {
    patched.ttsVoiceId = DEFAULT_ELEVENLABS_VOICE_ID;
  }

  if (!Number.isFinite(patched.streamingChunkSec) || patched.streamingChunkSec < 1) {
    patched.streamingChunkSec = defaultVoiceSettings.streamingChunkSec;
  }

  if (!Number.isFinite(patched.vadThreshold) || patched.vadThreshold < 0 || patched.vadThreshold > 1) {
    patched.vadThreshold = defaultVoiceSettings.vadThreshold;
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