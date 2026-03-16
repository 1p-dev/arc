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
};

function normaliseVoiceSettings(settings: VoiceSettings): VoiceSettings {
  const patched = { ...settings };

  // Migrate: ensure a voice LLM model is always set.
  if (!patched.voiceModel.trim()) {
    patched.voiceModel = defaultVoiceSettings.voiceModel;
  }
  if (!patched.voiceModelProvider.trim()) {
    patched.voiceModelProvider = defaultVoiceSettings.voiceModelProvider;
  }

  if (patched.ttsProvider === "elevenlabs" && !patched.ttsVoiceId.trim()) {
    patched.ttsVoiceId = DEFAULT_ELEVENLABS_VOICE_ID;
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
