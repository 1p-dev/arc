import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  defaultVoiceSettings,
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

function AutoSendProbe() {
  const { settings, update, replace, reset } = useVoiceSettings();
  return (
    <>
      <output aria-label="Auto send state">{String(settings.autoSubmitEnabled)}</output>
      <output aria-label="Auto send settings">{JSON.stringify(settings)}</output>
      <button type="button" onClick={() => update({ autoSubmitEnabled: false })}>
        Turn off
      </button>
      <button type="button" onClick={() => update({ autoSubmitEnabled: true })}>
        Turn on
      </button>
      <button
        type="button"
        onClick={() => replace({ ...defaultVoiceSettings, autoSubmitEnabled: false, sttLanguage: "es" })}
      >
        Replace off
      </button>
      <button type="button" onClick={() => reset()}>
        Reset
      </button>
    </>
  );
}

function TabProbe({ tab }: { tab: string }) {
  const { settings, update } = useVoiceSettings();
  return (
    <>
      <output aria-label={`${tab} auto send`}>{String(settings.autoSubmitEnabled)}</output>
      <output aria-label={`${tab} timing`}>{settings.autoSubmitSensitivity}</output>
      <output aria-label={`${tab} language`}>{settings.sttLanguage}</output>
      <output aria-label={`${tab} voice`}>{settings.ttsVoiceId}</output>
      <button type="button" onClick={() => update({ autoSubmitEnabled: false })}>
        {tab} turn off
      </button>
      <button type="button" onClick={() => update({ autoSubmitSensitivity: "quick" })}>
        {tab} set quick
      </button>
      <button type="button" onClick={() => update({ sttLanguage: "fr" })}>
        {tab} set French
      </button>
    </>
  );
}

function dispatchVoiceStorage(key: string | null = "aa:voice-settings", storageArea: Storage | null = localStorage) {
  act(() => {
    window.dispatchEvent(new StorageEvent("storage", { key, storageArea }));
  });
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

  it("defaults Auto send on with Balanced timing in a fresh browser", () => {
    render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );

    const settings = JSON.parse(screen.getByLabelText("Auto send settings").textContent ?? "{}");
    expect(settings.autoSubmitEnabled).toBe(true);
    expect(settings.autoSubmitSensitivity).toBe("balanced");
  });

  it("migrates prior stored settings with Auto send off to on once while keeping other settings", () => {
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
      ttsSpeed: 1.25,
      composerMicMode: "voice-note",
      autoSubmitEnabled: false,
      autoSubmitSensitivity: "patient",
      continueListeningEnabled: true,
      recordingInputDeviceId: "usb-mic-7",
      voiceShortcut: savedShortcut,
    }));

    const firstMount = render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );

    const settings = JSON.parse(screen.getByLabelText("Auto send settings").textContent ?? "{}");
    expect(settings.autoSubmitEnabled).toBe(true);
    expect(settings.sttLanguage).toBe("fr");
    expect(settings.ttsSpeed).toBe(1.25);
    expect(settings.composerMicMode).toBe("voice-note");
    expect(settings.autoSubmitSensitivity).toBe("patient");
    expect(settings.continueListeningEnabled).toBe(true);
    expect(settings.recordingInputDeviceId).toBe("usb-mic-7");
    expect(settings.voiceShortcut).toEqual(savedShortcut);

    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");
    firstMount.unmount();

    render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");
  });

  it("keeps Auto send off across replace and reload, and Reset turns it back on", () => {
    const firstMount = render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Replace off" }));
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");
    firstMount.unmount();

    const secondMount = render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("true");
    secondMount.unmount();

    render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("true");
  });

  it("keeps Auto send off when voice models arrive after switching it off, and across reload", () => {
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      sttProvider: "openai",
      ttsProvider: "openai",
      autoSubmitEnabled: false,
    }));

    const firstMount = render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("true");

    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");

    act(() => setVoiceModelsForTest({ revision: 1, providers: { openai: openaiVoices } }));
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");
    firstMount.unmount();

    render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");
  });

  it("keeps Auto send on and does not break when storage refuses writes", () => {
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      sttLanguage: "de",
      autoSubmitEnabled: false,
    }));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });

    render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );

    const settings = JSON.parse(screen.getByLabelText("Auto send settings").textContent ?? "{}");
    expect(settings.autoSubmitEnabled).toBe(true);
    expect(settings.sttLanguage).toBe("de");

    expect(() => fireEvent.click(screen.getByRole("button", { name: "Turn off" }))).not.toThrow();
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");

    expect(() => act(() => setVoiceModelsForTest({ revision: 1, providers: { elevenlabs: openaiVoices } }))).not.toThrow();
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");

    expect(() => fireEvent.click(screen.getByRole("button", { name: "Reset" }))).not.toThrow();
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("true");
  });

  it("keeps Auto send off after an old tab overwrites aa:voice-settings without any mark", () => {
    const firstMount = render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("true");

    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");
    firstMount.unmount();

    // Simulate an open tab running the older bundle writing the whole settings object without a mark.
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      ...defaultVoiceSettings,
      autoSubmitEnabled: false,
      sttLanguage: "fr",
    }));

    render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");
    const settings = JSON.parse(screen.getByLabelText("Auto send settings").textContent ?? "{}");
    expect(settings.sttLanguage).toBe("fr");
  });

  it("keeps Auto send off across reload when switched off in a fresh browser", () => {
    const firstMount = render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("true");

    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");
    firstMount.unmount();

    render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");
  });

  it("defaults Auto send on without throwing when stored settings are broken, empty, null, a list, or a number", () => {
    for (const raw of ["{not-json", "", "null", "[]", "42"]) {
      localStorage.clear();
      localStorage.setItem("aa:voice-settings", raw);

      const mounted = render(
        <VoiceSettingsProvider>
          <AutoSendProbe />
        </VoiceSettingsProvider>,
      );
      expect(screen.getByLabelText("Auto send state")).toHaveTextContent("true");
      mounted.unmount();
    }
  });

  it("never stores any migration mark inside the aa:voice-settings object", () => {
    localStorage.setItem("aa:voice-settings", JSON.stringify({ autoSubmitEnabled: false }));

    const mounted = render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    const expectedKeys = Object.keys(defaultVoiceSettings).sort();
    expect(Object.keys(JSON.parse(localStorage.getItem("aa:voice-settings") ?? "{}")).sort()).toEqual(expectedKeys);

    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(Object.keys(JSON.parse(localStorage.getItem("aa:voice-settings") ?? "{}")).sort()).toEqual(expectedKeys);

    act(() => setVoiceModelsForTest({ revision: 1, providers: { elevenlabs: openaiVoices } }));
    expect(Object.keys(JSON.parse(localStorage.getItem("aa:voice-settings") ?? "{}")).sort()).toEqual(expectedKeys);

    fireEvent.click(screen.getByRole("button", { name: "Replace off" }));
    expect(Object.keys(JSON.parse(localStorage.getItem("aa:voice-settings") ?? "{}")).sort()).toEqual(expectedKeys);

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(Object.keys(JSON.parse(localStorage.getItem("aa:voice-settings") ?? "{}")).sort()).toEqual(expectedKeys);
    mounted.unmount();
  });

  it("leaves stored Auto send off alone across loads when the chosen mark is present", () => {
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      autoSubmitEnabled: false,
      sttLanguage: "fr",
    }));
    localStorage.setItem("aa:voice-settings:auto-submit-chosen", "1");

    const firstMount = render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");
    const settings = JSON.parse(screen.getByLabelText("Auto send settings").textContent ?? "{}");
    expect(settings.sttLanguage).toBe("fr");
    firstMount.unmount();

    render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("false");
  });

  it("still migrates stored Auto send off to on once when the chosen mark is absent", () => {
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      autoSubmitEnabled: false,
      sttLanguage: "es",
    }));

    render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("true");
    expect(localStorage.getItem("aa:voice-settings:auto-submit-chosen")).toBeNull();
  });

  it("keeps stored Auto send on when the chosen mark is present and writes the mark on toggle", () => {
    const CHOSEN_KEY = "aa:voice-settings:auto-submit-chosen";
    localStorage.setItem("aa:voice-settings", JSON.stringify({ autoSubmitEnabled: true }));
    localStorage.setItem(CHOSEN_KEY, "1");

    const firstMount = render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Auto send state")).toHaveTextContent("true");
    firstMount.unmount();

    localStorage.clear();
    const secondMount = render(
      <VoiceSettingsProvider>
        <AutoSendProbe />
      </VoiceSettingsProvider>,
    );
    expect(localStorage.getItem(CHOSEN_KEY)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(localStorage.getItem(CHOSEN_KEY)).toBe("1");

    localStorage.removeItem(CHOSEN_KEY);
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    expect(localStorage.getItem(CHOSEN_KEY)).toBe("1");
    secondMount.unmount();
  });

  it("syncs Auto send off across open tabs and keeps it off when the other tab changes another setting", () => {
    const CHOSEN_KEY = "aa:voice-settings:auto-submit-chosen";
    const tabs = render(
      <>
        <VoiceSettingsProvider>
          <TabProbe tab="A" />
        </VoiceSettingsProvider>
        <VoiceSettingsProvider>
          <TabProbe tab="B" />
        </VoiceSettingsProvider>
      </>,
    );

    expect(screen.getByLabelText("A auto send")).toHaveTextContent("true");
    expect(screen.getByLabelText("B auto send")).toHaveTextContent("true");

    fireEvent.click(screen.getByRole("button", { name: "A turn off" }));
    expect(localStorage.getItem(CHOSEN_KEY)).toBe("1");
    localStorage.removeItem(CHOSEN_KEY);
    dispatchVoiceStorage();
    expect(screen.getByLabelText("B auto send")).toHaveTextContent("false");
    expect(localStorage.getItem(CHOSEN_KEY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "B set quick" }));
    expect(localStorage.getItem(CHOSEN_KEY)).toBeNull();
    dispatchVoiceStorage();
    expect(screen.getByLabelText("A auto send")).toHaveTextContent("false");
    expect(screen.getByLabelText("B auto send")).toHaveTextContent("false");
    expect(screen.getByLabelText("A timing")).toHaveTextContent("quick");
    expect(screen.getByLabelText("B timing")).toHaveTextContent("quick");
    expect(JSON.parse(localStorage.getItem("aa:voice-settings") ?? "{}").autoSubmitEnabled).toBe(false);
    tabs.unmount();

    // Reloading either tab keeps Auto send off.
    render(
      <VoiceSettingsProvider>
        <TabProbe tab="Reloaded" />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Reloaded auto send")).toHaveTextContent("false");
    expect(screen.getByLabelText("Reloaded timing")).toHaveTextContent("quick");
  });

  it("does not overwrite another tab's change even before a storage event arrives", () => {
    render(
      <>
        <VoiceSettingsProvider>
          <TabProbe tab="A" />
        </VoiceSettingsProvider>
        <VoiceSettingsProvider>
          <TabProbe tab="B" />
        </VoiceSettingsProvider>
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "A turn off" }));
    // Tab B writes another setting before receiving the storage event from Tab A.
    fireEvent.click(screen.getByRole("button", { name: "B set quick" }));

    expect(screen.getByLabelText("B auto send")).toHaveTextContent("false");
    expect(screen.getByLabelText("B timing")).toHaveTextContent("quick");
    const stored = JSON.parse(localStorage.getItem("aa:voice-settings") ?? "{}");
    expect(stored.autoSubmitEnabled).toBe(false);
    expect(stored.autoSubmitSensitivity).toBe("quick");
  });

  it("keeps another tab's settings when voice models arrive in a second tab", () => {
    localStorage.setItem("aa:voice-settings:auto-submit-default-on", "1");
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      sttProvider: "openai",
      ttsProvider: "openai",
      ttsVoiceId: "nova",
      autoSubmitEnabled: true,
    }));

    const tabA = render(
      <VoiceSettingsProvider>
        <TabProbe tab="A" />
      </VoiceSettingsProvider>,
    );
    render(
      <VoiceSettingsProvider>
        <TabProbe tab="B" />
      </VoiceSettingsProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "A turn off" }));
    fireEvent.click(screen.getByRole("button", { name: "A set French" }));
    tabA.unmount();

    // Voice models arrive in Tab B alone before it hears the storage event from Tab A.
    act(() => setVoiceModelsForTest({ revision: 1, providers: { openai: openaiVoices } }));

    expect(screen.getByLabelText("B voice")).toHaveTextContent("alloy");
    expect(screen.getByLabelText("B auto send")).toHaveTextContent("false");
    expect(screen.getByLabelText("B language")).toHaveTextContent("fr");
    const stored = JSON.parse(localStorage.getItem("aa:voice-settings") ?? "{}");
    expect(stored.ttsVoiceId).toBe("alloy");
    expect(stored.autoSubmitEnabled).toBe(false);
    expect(stored.sttLanguage).toBe("fr");
  });

  it("runs the one-time Auto send migration once with two open tabs and never turns it back on", () => {
    localStorage.setItem("aa:voice-settings", JSON.stringify({
      autoSubmitEnabled: false,
      sttLanguage: "de",
    }));

    const tabA = render(
      <VoiceSettingsProvider>
        <TabProbe tab="A" />
      </VoiceSettingsProvider>,
    );
    const tabB = render(
      <VoiceSettingsProvider>
        <TabProbe tab="B" />
      </VoiceSettingsProvider>,
    );

    expect(screen.getByLabelText("A auto send")).toHaveTextContent("true");
    expect(screen.getByLabelText("B auto send")).toHaveTextContent("true");
    expect(screen.getByLabelText("B language")).toHaveTextContent("de");

    fireEvent.click(screen.getByRole("button", { name: "A turn off" }));
    dispatchVoiceStorage();
    expect(screen.getByLabelText("B auto send")).toHaveTextContent("false");

    fireEvent.click(screen.getByRole("button", { name: "B set quick" }));
    dispatchVoiceStorage();
    expect(screen.getByLabelText("A auto send")).toHaveTextContent("false");
    expect(screen.getByLabelText("B auto send")).toHaveTextContent("false");
    tabA.unmount();
    tabB.unmount();

    render(
      <VoiceSettingsProvider>
        <TabProbe tab="C" />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("C auto send")).toHaveTextContent("false");
    expect(screen.getByLabelText("C timing")).toHaveTextContent("quick");
    expect(screen.getByLabelText("C language")).toHaveTextContent("de");
  });

  it("writes the migration mark before turning Auto send off in a fresh browser with two tabs", () => {
    const writtenKeys: string[] = [];
    const origSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      writtenKeys.push(key);
      return origSetItem.call(this, key, value);
    });

    const tabs = render(
      <>
        <VoiceSettingsProvider>
          <TabProbe tab="A" />
        </VoiceSettingsProvider>
        <VoiceSettingsProvider>
          <TabProbe tab="B" />
        </VoiceSettingsProvider>
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "A turn off" }));
    expect(writtenKeys).toEqual([
      "aa:voice-settings:auto-submit-default-on",
      "aa:voice-settings",
      "aa:voice-settings:auto-submit-chosen",
    ]);

    dispatchVoiceStorage();
    expect(screen.getByLabelText("B auto send")).toHaveTextContent("false");
    tabs.unmount();

    render(
      <VoiceSettingsProvider>
        <TabProbe tab="C" />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("C auto send")).toHaveTextContent("false");
  });

  it("never writes back on storage events and ignores corrupt payloads or sessionStorage clears", () => {
    render(
      <>
        <VoiceSettingsProvider>
          <TabProbe tab="A" />
        </VoiceSettingsProvider>
        <VoiceSettingsProvider>
          <TabProbe tab="B" />
        </VoiceSettingsProvider>
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "A turn off" }));

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    dispatchVoiceStorage();
    dispatchVoiceStorage();
    expect(screen.getByLabelText("B auto send")).toHaveTextContent("false");
    expect(setItemSpy).not.toHaveBeenCalled();

    // Unrelated sessionStorage clear is ignored.
    dispatchVoiceStorage(null, sessionStorage);
    expect(screen.getByLabelText("B auto send")).toHaveTextContent("false");

    // Corrupt storage payload does not throw or wipe in-memory settings.
    setItemSpy.mockRestore();
    localStorage.setItem("aa:voice-settings", "{not-json");
    const spyAfterCorrupt = vi.spyOn(Storage.prototype, "setItem");
    expect(() => dispatchVoiceStorage()).not.toThrow();
    expect(screen.getByLabelText("B auto send")).toHaveTextContent("false");
    expect(spyAfterCorrupt).not.toHaveBeenCalled();

    // Clearing localStorage resets open tabs to defaults without writing back.
    localStorage.clear();
    dispatchVoiceStorage(null, localStorage);
    expect(screen.getByLabelText("A auto send")).toHaveTextContent("true");
    expect(screen.getByLabelText("B auto send")).toHaveTextContent("true");
    expect(spyAfterCorrupt).not.toHaveBeenCalled();
  });
});
