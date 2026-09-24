/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState, type ReactNode } from "react";
import {
  DEFAULT_AUTO_SUBMIT_SENSITIVITY,
  isAutoSubmitSensitivity,
  type AutoSubmitSensitivity,
} from "@/lib/audio-auto-submit";
import { isVoiceShortcut, type VoiceShortcut } from "@/lib/voice-shortcut";

export interface VoiceSettings {
  agentId: string;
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
  /** Preferred microphone for chat voice messages. Empty uses the browser default. */
  recordingInputDeviceId: string;
  /** Desktop keyboard shortcut that starts and stops a voice note. Null is off. */
  voiceShortcut: VoiceShortcut | null;
}

const STORAGE_KEY = "aa:voice-settings";
const DEFAULT_ELEVENLABS_VOICE_ID = "21m00Tcm4TlvDq8ikWAM";
const DEFAULT_OPENAI_VOICE_ID = "alloy";
const OPENAI_TTS_VOICES = new Set([
  "alloy", "ash", "ballad", "coral", "echo", "sage",
  "shimmer", "verse", "marin", "cedar",
]);

export const defaultVoiceSettings: VoiceSettings = {
  agentId: "main",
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
  autoSubmitEnabled: false,
  autoSubmitSensitivity: DEFAULT_AUTO_SUBMIT_SENSITIVITY,
  continueListeningEnabled: false,
  recordingInputDeviceId: "",
  voiceShortcut: null,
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

function normaliseVoiceSettings(settings: VoiceSettings): VoiceSettings {
  const patched = { ...settings } as VoiceSettings & {
    voiceModelProvider?: unknown;
    voiceModel?: unknown;
  };

  // Voice used to persist a separate LLM selection in this browser store.
  // Model choice now belongs to the chat session and the Model Router.
  delete patched.voiceModelProvider;
  delete patched.voiceModel;

  // Migrate: voice used to be pinned to the internal `passthrough` fast-lane
  // agent (stored as the default in this browser store). Voice now routes
  // through the agent the chat is bound to; the stored agentId is only the
  // fallback for surfaces with no chat context, so a lingering passthrough
  // pin must not survive (its base prompt is suppressed — no skills, no
  // identity).
  if (!patched.agentId.trim() || patched.agentId.trim() === "passthrough") {
    patched.agentId = "main";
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

  // OpenAI voices for calls are the ones a Realtime session also speaks, as
  // voice_setup allows, since an agent with fast voice on answers in its own
  // OpenAI voice. The mode itself is that agent's switch, decided by the
  // runtime, never these settings. Reset legacy TTS-only voices (Nova, Fable,
  // Onyx) and foreign IDs to a current Realtime-compatible voice.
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

  if (typeof patched.recordingInputDeviceId !== "string") {
    patched.recordingInputDeviceId = defaultVoiceSettings.recordingInputDeviceId;
  }

  if (!isVoiceShortcut(patched.voiceShortcut)) {
    patched.voiceShortcut = null;
  }

  return patched;
}

function loadVoiceSettings(): VoiceSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const settings = normaliseVoiceSettings({ ...defaultVoiceSettings, ...JSON.parse(raw) });
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
      } catch {
        // Keep the loaded settings in memory when storage is read-only/full.
      }
      return settings;
    }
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
