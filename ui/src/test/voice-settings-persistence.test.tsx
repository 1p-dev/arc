import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  VoiceSettingsProvider,
  useVoiceSettings,
} from "@/contexts/VoiceSettingsContext";
import { VoiceConfigurationForm } from "@/components/voice/VoiceConfigurationForm";
import { setVoiceModelsForTest } from "@/gateway/voiceGatewayApi";
import { fixtureModel, fixtureVoiceModels } from "@/test/helpers/models";

// The OpenAI voices a call may use are the catalogue's Realtime model's; here
// the kind-block fixture's, as voice.models would send them.
const openaiVoices = fixtureVoiceModels();
const realtimeVoices = openaiVoices.realtime.find((row) => row.id === openaiVoices.defaults["realtime-voice"])?.voices ?? [];

function SensitivityProbe() {
  const { settings, update } = useVoiceSettings();
  return (
    <>
      <output aria-label="Saved Auto timing">{settings.autoSubmitSensitivity}</output>
      <button
        type="button"
        onClick={() => update({ autoSubmitSensitivity: "quick" })}
      >
        Save Quick
      </button>
    </>
  );
}

function VoiceProbe() {
  const { settings } = useVoiceSettings();
  return <output aria-label="Saved OpenAI voice">{settings.ttsVoiceId}</output>;
}

function SettingsProbe() {
  const { settings, update } = useVoiceSettings();
  return (
    <>
      <output aria-label="Saved voice settings">{JSON.stringify(settings)}</output>
      <VoiceConfigurationForm value={settings} onChange={update} />
    </>
  );
}

afterEach(() => {
  localStorage.clear();
  setVoiceModelsForTest(null);
});

describe("voice settings persistence", () => {
  it("defaults Auto timing to Balanced and restores the browser selection", () => {
    localStorage.clear();

    const firstMount = render(
      <VoiceSettingsProvider>
        <SensitivityProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Saved Auto timing")).toHaveTextContent("balanced");

    fireEvent.click(screen.getByRole("button", { name: "Save Quick" }));
    expect(screen.getByLabelText("Saved Auto timing")).toHaveTextContent("quick");
    firstMount.unmount();

    render(
      <VoiceSettingsProvider>
        <SensitivityProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Saved Auto timing")).toHaveTextContent("quick");
  });

  it("migrates a legacy OpenAI TTS-only voice to a Realtime voice", () => {
    setVoiceModelsForTest({ revision: 1, providers: { openai: openaiVoices } });
    expect(realtimeVoices).not.toContain("nova");
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      ttsProvider: "openai",
      ttsVoiceId: "nova",
    }));

    render(
      <VoiceSettingsProvider>
        <VoiceProbe />
      </VoiceSettingsProvider>,
    );

    expect(screen.getByLabelText("Saved OpenAI voice")).toHaveTextContent("alloy");
  });

  it("preserves a current OpenAI Realtime voice", () => {
    setVoiceModelsForTest({ revision: 1, providers: { openai: openaiVoices } });
    const current = realtimeVoices.at(-1) ?? "";
    expect(current).not.toBe("");
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      ttsProvider: "openai",
      ttsVoiceId: current,
    }));

    render(
      <VoiceSettingsProvider>
        <VoiceProbe />
      </VoiceSettingsProvider>,
    );

    expect(screen.getByLabelText("Saved OpenAI voice")).toHaveTextContent(current);
  });

  it("removes legacy voice model settings and no longer renders a model override", () => {
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      voiceModelProvider: fixtureModel("api-mini").provider,
      voiceModel: fixtureModel("api-mini").id,
    }));

    render(
      <VoiceSettingsProvider>
        <SettingsProbe />
      </VoiceSettingsProvider>,
    );

    const settings = JSON.parse(screen.getByLabelText("Saved voice settings").textContent ?? "{}");
    const stored = JSON.parse(localStorage.getItem("aa:voice-settings") ?? "{}");
    expect(settings).not.toHaveProperty("voiceModelProvider");
    expect(settings).not.toHaveProperty("voiceModel");
    expect(stored).not.toHaveProperty("voiceModelProvider");
    expect(stored).not.toHaveProperty("voiceModel");
    expect(screen.queryByText("Voice LLM")).not.toBeInTheDocument();
    expect(screen.getByText("Speech to text")).toBeInTheDocument();
    expect(screen.getByText("Text to speech")).toBeInTheDocument();
  });

  it("strips retired streaming and VAD fields cleanly while preserving unrelated saved settings", () => {
    const savedShortcut = {
      code: "Backquote",
      key: "`",
      ctrl: true,
      alt: false,
      shift: false,
      meta: false,
    };
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      sttLanguage: "fr",
      ttsSpeed: 1.15,
      autoSubmitEnabled: true,
      autoSubmitSensitivity: "patient",
      continueListeningEnabled: true,
      recordingInputDeviceId: "usb-mic-42",
      voiceShortcut: savedShortcut,
      streamingEnabled: true,
      streamingChunkSec: 7,
      vadEnabled: true,
      vadThreshold: 0.08,
    }));

    render(
      <VoiceSettingsProvider>
        <SettingsProbe />
      </VoiceSettingsProvider>,
    );

    const settings = JSON.parse(screen.getByLabelText("Saved voice settings").textContent ?? "{}");
    const stored = JSON.parse(localStorage.getItem("aa:voice-settings") ?? "{}");

    for (const retiredKey of ["streamingEnabled", "streamingChunkSec", "vadEnabled", "vadThreshold"]) {
      expect(settings).not.toHaveProperty(retiredKey);
      expect(stored).not.toHaveProperty(retiredKey);
    }

    expect(settings.composerMicMode).toBe("dictate");
    expect(settings.sttLanguage).toBe("fr");
    expect(settings.ttsSpeed).toBe(1.15);
    expect(settings.autoSubmitEnabled).toBe(true);
    expect(settings.autoSubmitSensitivity).toBe("patient");
    expect(settings.continueListeningEnabled).toBe(true);
    expect(settings.pauseAfterHandsFreeTurns).toBe(false);
    expect(settings.recordingInputDeviceId).toBe("usb-mic-42");
    expect(settings.voiceShortcut).toEqual(savedShortcut);
    expect(screen.queryByText("Advanced")).not.toBeInTheDocument();
    expect(screen.queryByText("Stream mic in chunks")).not.toBeInTheDocument();
  });
});
