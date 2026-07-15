import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  VoiceSettingsProvider,
  useVoiceSettings,
} from "@/contexts/VoiceSettingsContext";
import { VoiceConfigurationForm } from "@/components/voice/VoiceConfigurationForm";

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
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      ttsProvider: "openai",
      ttsVoiceId: "marin",
    }));

    render(
      <VoiceSettingsProvider>
        <VoiceProbe />
      </VoiceSettingsProvider>,
    );

    expect(screen.getByLabelText("Saved OpenAI voice")).toHaveTextContent("marin");
  });

  it("removes legacy voice model settings and no longer renders a model override", () => {
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      voiceModelProvider: "anthropic",
      voiceModel: "claude-haiku-4-5-20251001",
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
});
