/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Admin > Voice > You: how the person in this browser talks and listens, the same settings as the options beside the mic.

const devices = vi.hoisted(() => ({ list: [] as Array<{ deviceId: string; label: string }>, phone: false }));

vi.mock("@/hooks/useAudioInputDevices", () => ({ useAudioInputDevices: () => devices.list }));
vi.mock("@/hooks/useVoiceShortcut", () => ({ useVoiceShortcutSupported: () => !devices.phone }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => devices.phone }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));

import { VoiceConfigurationForm } from "@/components/voice/VoiceConfigurationForm";
import { YouTab } from "@/components/voice-page/you/YouTab";
import { defaultVoiceSettings, VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";
import { AUDIO_PLAYBACK_RATE_STORAGE_KEY, subscribeAudioPlaybackRate } from "@/lib/audio-playback-rate";

const KEY = "aa:voice-settings";
// A free-text box once saved this as a language, and a live call was refused over it.
const TYPED_ID = "zqsudw0xdruwhfol0rvmrpmq";
const stored = () => JSON.parse(window.localStorage.getItem(KEY) ?? "{}");
const store = (settings: Record<string, unknown>) =>
  window.localStorage.setItem(KEY, JSON.stringify({ ...defaultVoiceSettings, ...settings }));

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  window.localStorage.clear();
  devices.list = [];
  devices.phone = false;
});
afterEach(cleanup);

const renderYou = () =>
  render(
    <VoiceSettingsProvider>
      <YouTab />
    </VoiceSettingsProvider>,
  );
const row = (name: string) => document.querySelector(`[data-voice-row="${name}"]`) as HTMLElement;
const language = () => screen.getByRole("combobox", { name: "Language you speak on calls" });

async function chooseLanguage(name: string) {
  fireEvent.keyDown(language(), { key: "ArrowDown" });
  fireEvent.click(within(await screen.findByRole("listbox")).getByRole("option", { name }));
}

describe("Voice > You", () => {
  it("keeps what a tap on the mic does", () => {
    renderYou();
    fireEvent.click(screen.getByRole("radio", { name: "Voice note" }));
    expect(stored().composerMicMode).toBe("voice-note");
  });

  it("shows Auto send's pause only while Auto send is on, and keeps the choice", () => {
    renderYou();
    expect(screen.getByRole("group", { name: "Pause before sending" })).toBeInTheDocument();
    expect(row("auto-send")).toHaveTextContent("Sends after 2 seconds of quiet.");
    fireEvent.click(screen.getByRole("radio", { name: "Patient" }));
    expect(stored().autoSubmitSensitivity).toBe("patient");
    expect(row("auto-send")).toHaveTextContent("Sends after 4 seconds of quiet.");
    fireEvent.click(screen.getByRole("checkbox", { name: "Auto send" }));
    expect(stored().autoSubmitEnabled).toBe(false);
    expect(screen.queryByRole("group", { name: "Pause before sending" })).toBeNull();
  });

  it("offers the pause after 3 turns only while Continue listening is on", () => {
    renderYou();
    expect(row("pause-after-turns")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Continue listening" }));
    expect(stored().continueListeningEnabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Pause after a few hands-free turns" }));
    expect(stored().pauseAfterHandsFreeTurns).toBe(true);
  });

  it("offers a microphone only when there is a choice", async () => {
    renderYou();
    expect(row("microphone")).toBeNull();
    cleanup();
    devices.list = [
      { deviceId: "a", label: "Desk microphone" },
      { deviceId: "b", label: "Headset" },
    ];
    renderYou();
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Microphone" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Headset" }));
    expect(stored().recordingInputDeviceId).toBe("b");
  });

  it("offers the shortcut, and none on a phone, which has no keyboard", () => {
    renderYou();
    expect(screen.getByRole("group", { name: "Shortcut" })).toBeInTheDocument();
    cleanup();
    devices.phone = true;
    renderYou();
    expect(screen.queryByRole("group", { name: "Shortcut" })).toBeNull();
  });

  it("sets the playback speed, and the clips already loaded hear it", () => {
    const heard: number[] = [];
    const stop = subscribeAudioPlaybackRate((rate) => heard.push(rate));
    renderYou();
    const speed = screen.getByRole("group", { name: "Playback speed" });
    expect(within(speed).getAllByRole("radio").map((choice) => choice.textContent)).toEqual(["0.5×", "0.75×", "1×", "1.25×", "1.5×", "2×"]);
    fireEvent.click(within(speed).getByRole("radio", { name: "2×" }));
    expect(window.localStorage.getItem(AUDIO_PLAYBACK_RATE_STORAGE_KEY)).toBe("2");
    expect(heard).toEqual([2]);
    stop();
  });

  it("says where Speak back is, which is each chat's own", () => {
    renderYou();
    expect(row("speak-back")).toHaveTextContent("on or off in each chat, beside the message box");
    expect(screen.queryByRole("checkbox", { name: "Speak back" })).toBeNull();
  });
});

describe("the language you speak on calls", () => {
  it("offers Automatic, then languages by name, and writes only a language tag", async () => {
    renderYou();
    fireEvent.keyDown(language(), { key: "ArrowDown" });
    const names = within(await screen.findByRole("listbox"))
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(names[0]).toBe("Automatic");
    expect(names.slice(1)).toEqual([...names.slice(1)].sort((a, b) => a!.localeCompare(b!, "en")));
    fireEvent.click(screen.getByRole("option", { name: "German" }));
    await waitFor(() => expect(stored().sttLanguage).toBe("de"));
    await chooseLanguage("Automatic");
    await waitFor(() => expect(stored().sttLanguage).toBe(""));
  });

  it("shows a stored value that is no language tag as Automatic, and keeps it until a choice is made", async () => {
    store({ sttLanguage: TYPED_ID });
    renderYou();
    expect(language()).toHaveTextContent("Automatic");
    expect(stored().sttLanguage).toBe(TYPED_ID);
    await chooseLanguage("Automatic");
    await waitFor(() => expect(stored().sttLanguage).toBe(""));
  });

  it("shows a tag stored in other capitals as its language, and writes the list's spelling when chosen", async () => {
    store({ sttLanguage: "EN" });
    renderYou();
    expect(language()).toHaveTextContent("English");
    await chooseLanguage("English");
    await waitFor(() => expect(stored().sttLanguage).toBe("en"));
  });

  it("is a choice in the Voice Harness too, never a text box", () => {
    const onChange = vi.fn();
    render(<VoiceConfigurationForm value={{ ...defaultVoiceSettings, sttLanguage: TYPED_ID }} onChange={onChange} />);
    const picker = screen.getByRole("combobox", { name: "Language" });
    expect(picker).toHaveTextContent("Automatic");
    expect(screen.queryByRole("textbox", { name: "Language" })).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(picker, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: "Spanish" }));
    expect(onChange).toHaveBeenCalledWith({ sttLanguage: "es" });
  });
});
