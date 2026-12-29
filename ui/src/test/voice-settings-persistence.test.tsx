import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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

function AutoSendDefaultProbe() {
  const { settings, update, reset } = useVoiceSettings();
  return (
    <>
      <output aria-label="Auto send enabled">{String(settings.autoSubmitEnabled)}</output>
      <output aria-label="STT language">{settings.sttLanguage}</output>
      <button type="button" onClick={() => update({ autoSubmitEnabled: true })}>
        Turn auto send on
      </button>
      <button type="button" onClick={() => update({ autoSubmitEnabled: false })}>
        Turn auto send off
      </button>
      <button type="button" onClick={() => update({ sttLanguage: "de" })}>
        Change language
      </button>
      <button type="button" onClick={() => reset()}>
        Reset voice settings
      </button>
    </>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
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

  it("defaults Auto send off, preserves stored on/off choices, and never writes the migration mark", () => {
    const MIGRATED_KEY = "aa:voice-settings:auto-submit-default-on";

    // Empty browser starts off; loading, changing another setting, and resetting never write the mark.
    localStorage.clear();
    const emptyMount = render(
      <VoiceSettingsProvider>
        <AutoSendDefaultProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send enabled")).toHaveTextContent("false");
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Change language" }));
    expect(screen.getByLabelText("STT language")).toHaveTextContent("de");
    expect(screen.getByLabelText("Auto send enabled")).toHaveTextContent("false");
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Reset voice settings" }));
    expect(screen.getByLabelText("Auto send enabled")).toHaveTextContent("false");
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();
    emptyMount.unmount();

    // Stored settings with Auto send on stay on.
    localStorage.clear();
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      autoSubmitEnabled: true,
      sttLanguage: "fr",
    }));
    const onMount = render(
      <VoiceSettingsProvider>
        <AutoSendDefaultProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send enabled")).toHaveTextContent("true");
    expect(screen.getByLabelText("STT language")).toHaveTextContent("fr");
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Change language" }));
    expect(screen.getByLabelText("Auto send enabled")).toHaveTextContent("true");
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();
    onMount.unmount();

    // Stored settings with Auto send off stay off across load, changing another setting, and reset.
    localStorage.clear();
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      autoSubmitEnabled: false,
      sttLanguage: "es",
    }));
    const offMount = render(
      <VoiceSettingsProvider>
        <AutoSendDefaultProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send enabled")).toHaveTextContent("false");
    expect(screen.getByLabelText("STT language")).toHaveTextContent("es");
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Change language" }));
    expect(screen.getByLabelText("Auto send enabled")).toHaveTextContent("false");
    expect(JSON.parse(localStorage.getItem("aa:voice-settings") ?? "{}").autoSubmitEnabled).toBe(false);
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Reset voice settings" }));
    expect(screen.getByLabelText("Auto send enabled")).toHaveTextContent("false");
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();
    offMount.unmount();
  });

  it("writes the chosen mark when switching Auto send on", () => {
    const CHOSEN_KEY = "aa:voice-settings:auto-submit-chosen";
    const MIGRATED_KEY = "aa:voice-settings:auto-submit-default-on";
    localStorage.clear();

    render(
      <VoiceSettingsProvider>
        <AutoSendDefaultProbe />
      </VoiceSettingsProvider>,
    );

    expect(localStorage.getItem(CHOSEN_KEY)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Turn auto send on" }));
    expect(screen.getByLabelText("Auto send enabled")).toHaveTextContent("true");
    expect(localStorage.getItem(CHOSEN_KEY)).toBe("1");
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();
  });

  it("writes the chosen mark when switching Auto send off", () => {
    const CHOSEN_KEY = "aa:voice-settings:auto-submit-chosen";
    const MIGRATED_KEY = "aa:voice-settings:auto-submit-default-on";
    localStorage.setItem("aa:voice-settings", JSON.stringify({ autoSubmitEnabled: true }));

    render(
      <VoiceSettingsProvider>
        <AutoSendDefaultProbe />
      </VoiceSettingsProvider>,
    );

    expect(localStorage.getItem(CHOSEN_KEY)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Turn auto send off" }));
    expect(screen.getByLabelText("Auto send enabled")).toHaveTextContent("false");
    expect(localStorage.getItem(CHOSEN_KEY)).toBe("1");
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();
  });

  it("does not write the chosen mark on load, other setting changes, arriving models, or reset", () => {
    const CHOSEN_KEY = "aa:voice-settings:auto-submit-chosen";
    const MIGRATED_KEY = "aa:voice-settings:auto-submit-default-on";
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      sttProvider: "openai",
      ttsProvider: "openai",
      ttsVoiceId: "nova",
      autoSubmitEnabled: false,
    }));

    render(
      <VoiceSettingsProvider>
        <AutoSendDefaultProbe />
      </VoiceSettingsProvider>,
    );
    expect(localStorage.getItem(CHOSEN_KEY)).toBeNull();
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Change language" }));
    expect(screen.getByLabelText("STT language")).toHaveTextContent("de");
    expect(localStorage.getItem(CHOSEN_KEY)).toBeNull();
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();

    act(() => setVoiceModelsForTest({ revision: 1, providers: { openai: openaiVoices } }));
    expect(localStorage.getItem(CHOSEN_KEY)).toBeNull();
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Reset voice settings" }));
    expect(screen.getByLabelText("Auto send enabled")).toHaveTextContent("false");
    expect(localStorage.getItem(CHOSEN_KEY)).toBeNull();
    expect(localStorage.getItem(MIGRATED_KEY)).toBeNull();
  });

  it("keeps the Auto send switch working when localStorage throws on write", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });

    render(
      <VoiceSettingsProvider>
        <AutoSendDefaultProbe />
      </VoiceSettingsProvider>,
    );

    expect(() => fireEvent.click(screen.getByRole("button", { name: "Turn auto send on" }))).not.toThrow();
    expect(screen.getByLabelText("Auto send enabled")).toHaveTextContent("true");

    expect(() => fireEvent.click(screen.getByRole("button", { name: "Turn auto send off" }))).not.toThrow();
    expect(screen.getByLabelText("Auto send enabled")).toHaveTextContent("false");
  });
});
