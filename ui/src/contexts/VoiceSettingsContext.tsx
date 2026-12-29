/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { getVoiceModels, useVoiceModelsSnapshot, type VoiceModelCatalogue } from "@/gateway/voiceGatewayApi";
import {
  DEFAULT_AUTO_SUBMIT_SENSITIVITY,
  isAutoSubmitSensitivity,
  type AutoSubmitSensitivity,
} from "@/lib/audio-auto-submit";
import { isVoiceShortcut, type VoiceShortcut } from "@/lib/voice-shortcut";
import { callVoicesFor, defaultVoiceFor } from "@/lib/voice-providers";

export type ComposerMicMode = "dictate" | "voice-note";

export function isComposerMicMode(value: unknown): value is ComposerMicMode {
  return value === "dictate" || value === "voice-note";
}

export interface VoiceSettings {
  agentId: string;
  sttProvider: string;
  sttModel: string;
  sttLanguage: string;
  ttsProvider: string;
  ttsModel: string;
  ttsVoiceId: string;
  ttsInstructions: string;
  ttsSpeed: number;
  /** Default behaviour when tapping the composer mic or pressing the voice shortcut. */
  composerMicMode: ComposerMicMode;
  /** Automatically submit a dictation or voice recording after a sustained pause. */
  autoSubmitEnabled: boolean;
  /** How long Auto waits after speech before submitting. */
  autoSubmitSensitivity: AutoSubmitSensitivity;
  /** Start listening again after a fresh assistant reply finishes. */
  continueListeningEnabled: boolean;
  /** Optional safety cap: pause Continue listening after 3 hands-free turns without deliberate input. */
  pauseAfterHandsFreeTurns: boolean;
  /** Preferred microphone for dictation, voice messages, and calls. Empty uses the browser default. */
  recordingInputDeviceId: string;
  /** Desktop keyboard shortcut that starts and stops dictation or a voice note. Null is off. */
  voiceShortcut: VoiceShortcut | null;
}

const STORAGE_KEY = "aa:voice-settings";
// Marks an explicit user toggle of Auto send so a later default-on rollout
// leaves deliberate choices alone (unread in this version).
const AUTO_SUBMIT_CHOSEN_KEY = "aa:voice-settings:auto-submit-chosen";

// Until the runtime's voice models are in hand, a fresh browser starts on
// this provider; once they are, a provider they do not list moves to the
// first one they do (normaliseVoiceProviders).
const FIRST_RUN_VOICE_PROVIDER = "elevenlabs";

// The models start empty: each is the model catalogue's default for its
// provider, filled in once the runtime's voice models are in hand (and left
// to the runtime, which applies the same defaults, until then).
export const defaultVoiceSettings: VoiceSettings = {
  agentId: "main",
  sttProvider: FIRST_RUN_VOICE_PROVIDER,
  sttModel: "",
  sttLanguage: "en",
  ttsProvider: FIRST_RUN_VOICE_PROVIDER,
  ttsModel: "",
  ttsVoiceId: defaultVoiceFor(FIRST_RUN_VOICE_PROVIDER) ?? "",
  ttsInstructions: "",
  ttsSpeed: 1.0,
  composerMicMode: "dictate",
  autoSubmitEnabled: false,
  autoSubmitSensitivity: DEFAULT_AUTO_SUBMIT_SENSITIVITY,
  continueListeningEnabled: false,
  pauseAfterHandsFreeTurns: false,
  recordingInputDeviceId: "",
  voiceShortcut: null,
};

/**
 * Keep the stored providers ones the runtime's voice models list: a provider
 * they do not name (one the runtime no longer offers for calls) becomes the
 * first they do. Without the voice models in hand, nothing changes.
 */
function normaliseVoiceProviders(patched: VoiceSettings, models: VoiceModelCatalogue | null): void {
  const listed = Object.keys(models?.providers ?? {});
  if (listed.length === 0) return;
  if (!listed.includes(patched.sttProvider)) patched.sttProvider = listed[0];
  if (!listed.includes(patched.ttsProvider)) patched.ttsProvider = listed[0];
}

/**
 * Keep the stored models ones the model catalogue has for the chosen
 * provider. A live call streams, so its transcription model must be one of
 * the provider's realtime rows: anything else (empty, the other provider's
 * model, a file-only model, or a retired id such as OpenAI's old Realtime
 * previews, which open the socket but never emit transcripts) becomes the
 * provider's default, as does a speech model the provider has no row for.
 * Without the runtime's voice models in hand, nothing changes.
 */
function normaliseVoiceModels(patched: VoiceSettings, models: VoiceModelCatalogue | null): void {
  const stt = models?.providers[patched.sttProvider];
  if (stt && !stt.transcription.some((row) => row.realtime && row.id === patched.sttModel.trim())) {
    patched.sttModel = stt.defaults["realtime-transcription"] ?? "";
  }
  const tts = models?.providers[patched.ttsProvider];
  if (tts && !tts.speech.some((row) => row.id === patched.ttsModel.trim())) {
    patched.ttsModel = tts.defaults.speech ?? "";
  }
}

export function normaliseVoiceSettings(
  settings: VoiceSettings,
  models: VoiceModelCatalogue | null = getVoiceModels(),
): VoiceSettings {
  const patched = { ...settings } as VoiceSettings & {
    voiceModelProvider?: unknown;
    voiceModel?: unknown;
    streamingEnabled?: unknown;
    streamingChunkSec?: unknown;
    vadEnabled?: unknown;
    vadThreshold?: unknown;
  };

  // Voice used to persist a separate LLM selection in this browser store.
  // Model choice now belongs to the chat session and the Model Router.
  delete patched.voiceModelProvider;
  delete patched.voiceModel;

  // Retire April 2026 experimental composer chunk/VAD switches (T-1206): live
  // dictation supersedes manual chunking, and the Whisper fallback manages its
  // own fixed chunking and VAD internally. Stripping these keys leaves existing
  // saved configs loading cleanly with all unrelated settings preserved.
  delete patched.streamingEnabled;
  delete patched.streamingChunkSec;
  delete patched.vadEnabled;
  delete patched.vadThreshold;

  // Migrate: voice used to be pinned to the internal `passthrough` fast-lane
  // agent (stored as the default in this browser store). Voice now routes
  // through the agent the chat is bound to; the stored agentId is only the
  // fallback for surfaces with no chat context, so a lingering passthrough
  // pin must not survive (its base prompt is suppressed — no skills, no
  // identity).
  if (!patched.agentId.trim() || patched.agentId.trim() === "passthrough") {
    patched.agentId = "main";
  }

  normaliseVoiceProviders(patched, models);
  normaliseVoiceModels(patched, models);

  // An empty voice becomes the provider's usual one, where the UI has one.
  const fallbackVoice = defaultVoiceFor(patched.ttsProvider);
  if (!patched.ttsVoiceId.trim() && fallbackVoice) {
    patched.ttsVoiceId = fallbackVoice;
  }

  // On a provider with a Realtime model, a call's voice is one a Realtime
  // session also speaks, as voice_setup allows, since an agent with fast
  // voice on answers in its own voice (OpenAI's legacy TTS-only voices, Nova,
  // Fable and Onyx, are not). The mode itself is that agent's switch, decided
  // by the runtime, never these settings. A voice the Realtime model does not
  // speak goes back to the provider's usual one. The voices are the
  // catalogue's; until they are in hand, the stored voice stands.
  const callVoices = callVoicesFor(models, patched.ttsProvider);
  if (callVoices) {
    const current = patched.ttsVoiceId.trim().toLowerCase();
    patched.ttsVoiceId = callVoices.has(current) ? current : (fallbackVoice ?? "");
  }

  if (!isComposerMicMode(patched.composerMicMode)) {
    patched.composerMicMode = defaultVoiceSettings.composerMicMode;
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

  if (typeof patched.pauseAfterHandsFreeTurns !== "boolean") {
    patched.pauseAfterHandsFreeTurns = defaultVoiceSettings.pauseAfterHandsFreeTurns;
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
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(normaliseVoiceSettings(settings)));
  } catch {
    // Keep the settings in memory when storage is read-only/full.
  }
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
  const models = useVoiceModelsSnapshot();

  // When the runtime's voice models arrive (or change), bring the stored
  // models and voice into line with them.
  useEffect(() => {
    if (!models) return;
    setSettings((prev) => {
      const next = normaliseVoiceSettings(prev, models);
      if (JSON.stringify(next) === JSON.stringify(prev)) return prev;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Keep the settings in memory when storage is read-only/full.
      }
      return next;
    });
  }, [models]);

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
    if (typeof patch.autoSubmitEnabled === "boolean") {
      try {
        localStorage.setItem(AUTO_SUBMIT_CHOSEN_KEY, "1");
      } catch {
        // Keep the switch working when storage is read-only/full.
      }
    }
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
