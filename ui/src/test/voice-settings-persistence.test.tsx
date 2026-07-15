import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  VoiceSettingsProvider,
  useVoiceSettings,
} from "@/contexts/VoiceSettingsContext";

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
});
