/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VoiceRecordingOptions } from "@/components/chat/VoiceRecordingOptions";
import { VoiceSettingsProvider, useVoiceSettings } from "@/contexts/VoiceSettingsContext";
import type { VoiceShortcut } from "@/lib/voice-shortcut";

const device = vi.hoisted(() => ({ mobile: false, finePointer: true }));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => device.mobile,
}));

const originalMatchMedia = window.matchMedia;

function matchMediaStub(query: string) {
  return {
    matches: /pointer|hover/.test(query) ? device.finePointer : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  } as MediaQueryList;
}

const F8: VoiceShortcut = { code: "F8", key: "F8", ctrl: false, alt: false, shift: false, meta: false };

function renderOptions(props: {
  voiceShortcut?: VoiceShortcut | null;
  onVoiceShortcutChange?: (shortcut: VoiceShortcut | null) => void;
} = {}) {
  return render(
    <VoiceRecordingOptions
      speakBackEnabled={false}
      speakBackPending={false}
      onSpeakBackChange={() => {}}
      continueListeningEnabled={false}
      onContinueListeningChange={() => {}}
      autoSubmitEnabled={false}
      onAutoSubmitChange={() => {}}
      autoSubmitSensitivity="balanced"
      onAutoSubmitSensitivityChange={() => {}}
      inputDeviceId=""
      onInputDeviceChange={() => {}}
      voiceShortcut={props.voiceShortcut ?? null}
      onVoiceShortcutChange={props.onVoiceShortcutChange ?? (() => {})}
    />,
  );
}

function openPopover() {
  fireEvent.click(screen.getByRole("button", { name: "Voice options" }));
  return screen.getByRole("dialog");
}

/** Keys land on the focused control, as they would in a browser, not on the window. */
function press(init: KeyboardEventInit) {
  fireEvent.keyDown(document.activeElement ?? document.body, init);
}

/** The composer's arrangement: settings from the provider, the popover editing them. */
function ProviderHarness() {
  const { settings, update } = useVoiceSettings();
  return (
    <>
      <output aria-label="Saved shortcut">{JSON.stringify(settings.voiceShortcut)}</output>
      <VoiceRecordingOptions
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={() => {}}
        continueListeningEnabled={false}
        onContinueListeningChange={() => {}}
        autoSubmitEnabled={false}
        onAutoSubmitChange={() => {}}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={() => {}}
        inputDeviceId=""
        onInputDeviceChange={() => {}}
        voiceShortcut={settings.voiceShortcut}
        onVoiceShortcutChange={(shortcut) => update({ voiceShortcut: shortcut })}
      />
    </>
  );
}

beforeEach(() => {
  device.mobile = false;
  device.finePointer = true;
  window.matchMedia = matchMediaStub;
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
  localStorage.clear();
});

describe("Voice options shortcut card", () => {
  it("sits beside the options on desktop, widening the popover rather than growing it", () => {
    renderOptions();
    const popover = openPopover();
    expect(popover.className).toContain("md:w-[30rem]");
    const card = within(popover).getByTestId("voice-shortcut-card");
    expect(within(card).getByText("Shortcut")).toBeInTheDocument();
    expect(within(card).getByTestId("voice-shortcut-binding")).toHaveTextContent("Not set");
    expect(within(card).getByRole("button", { name: "Set" })).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();
    // The existing options are untouched.
    expect(within(popover).getByRole("checkbox", { name: "Continue listening" })).toBeInTheDocument();
    expect(within(popover).getByRole("checkbox", { name: "Auto send" })).toBeInTheDocument();
  });

  it("captures the next key and saves it", () => {
    const onVoiceShortcutChange = vi.fn();
    renderOptions({ onVoiceShortcutChange });
    const popover = openPopover();
    const card = within(popover).getByTestId("voice-shortcut-card");

    fireEvent.click(within(card).getByRole("button", { name: "Set" }));
    expect(within(card).getByTestId("voice-shortcut-binding")).toHaveTextContent("Press the key or chord…");
    expect(within(card).getByRole("button", { name: "Cancel" })).toBeInTheDocument();

    // A modifier on its own keeps waiting for the key that completes the chord.
    press({ key: "Control", code: "ControlLeft", ctrlKey: true });
    expect(onVoiceShortcutChange).not.toHaveBeenCalled();
    expect(within(card).getByTestId("voice-shortcut-binding")).toHaveTextContent("Press the key or chord…");

    press({ key: "F8", code: "F8" });
    expect(onVoiceShortcutChange).toHaveBeenCalledWith(F8);
    expect(within(card).getByTestId("voice-shortcut-binding")).not.toHaveTextContent("Press the key");
    expect(within(card).getByRole("button", { name: "Set" })).toBeInTheDocument();
    // The popover survived the capture.
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("renders a saved chord as key caps with Change and Clear", () => {
    const onVoiceShortcutChange = vi.fn();
    renderOptions({
      voiceShortcut: { code: "KeyR", key: "R", ctrl: true, alt: false, shift: true, meta: false },
      onVoiceShortcutChange,
    });
    const card = within(openPopover()).getByTestId("voice-shortcut-card");
    const caps = Array.from(card.querySelectorAll("kbd"));
    expect(caps.map((cap) => cap.textContent)).toEqual(["Ctrl", "Shift", "R"]);
    expect(within(card).getByRole("button", { name: "Change" })).toBeInTheDocument();

    fireEvent.click(within(card).getByRole("button", { name: "Clear" }));
    expect(onVoiceShortcutChange).toHaveBeenCalledWith(null);
  });

  it("cancels a capture on Escape without closing the popover", () => {
    const onVoiceShortcutChange = vi.fn();
    renderOptions({ onVoiceShortcutChange });
    const card = within(openPopover()).getByTestId("voice-shortcut-card");

    fireEvent.click(within(card).getByRole("button", { name: "Set" }));
    press({ key: "Escape", code: "Escape" });

    expect(onVoiceShortcutChange).not.toHaveBeenCalled();
    expect(within(card).getByTestId("voice-shortcut-binding")).toHaveTextContent("Not set");
    expect(within(card).getByRole("button", { name: "Set" })).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("refuses a bare letter, says why, and keeps listening for a better one", () => {
    const onVoiceShortcutChange = vi.fn();
    renderOptions({ onVoiceShortcutChange });
    const card = within(openPopover()).getByTestId("voice-shortcut-card");

    fireEvent.click(within(card).getByRole("button", { name: "Set" }));
    press({ key: "r", code: "KeyR" });

    expect(onVoiceShortcutChange).not.toHaveBeenCalled();
    expect(within(card).getByRole("status")).toHaveTextContent(/R on its own would fire while you type/);
    expect(within(card).getByTestId("voice-shortcut-binding")).toHaveTextContent("Press the key or chord…");

    press({ key: "F9", code: "F9" });
    expect(onVoiceShortcutChange).toHaveBeenCalledWith({ ...F8, code: "F9", key: "F9" });
    expect(within(card).getByRole("status")).toHaveTextContent("");
  });

  it("refuses a browser-owned chord with the reason", () => {
    const onVoiceShortcutChange = vi.fn();
    renderOptions({ onVoiceShortcutChange });
    const card = within(openPopover()).getByTestId("voice-shortcut-card");

    fireEvent.click(within(card).getByRole("button", { name: "Set" }));
    press({ key: "t", code: "KeyT", ctrlKey: true });

    expect(onVoiceShortcutChange).not.toHaveBeenCalled();
    expect(within(card).getByRole("status")).toHaveTextContent(/Ctrl\+T belongs to the browser/);
  });

  it("is not rendered on mobile", () => {
    device.mobile = true;
    renderOptions();
    const popover = openPopover();
    expect(within(popover).queryByTestId("voice-shortcut-card")).not.toBeInTheDocument();
    expect(popover.className).not.toContain("md:w-[30rem]");
    expect(within(popover).getByRole("checkbox", { name: "Continue listening" })).toBeInTheDocument();
  });

  it("is not rendered on a touch-only device", () => {
    device.finePointer = false;
    renderOptions();
    expect(within(openPopover()).queryByTestId("voice-shortcut-card")).not.toBeInTheDocument();
  });

  it("is not rendered where nothing can save it", () => {
    render(
      <VoiceRecordingOptions
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={() => {}}
        continueListeningEnabled={false}
        onContinueListeningChange={() => {}}
        autoSubmitEnabled={false}
        onAutoSubmitChange={() => {}}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={() => {}}
        inputDeviceId=""
        onInputDeviceChange={() => {}}
      />,
    );
    expect(within(openPopover()).queryByTestId("voice-shortcut-card")).not.toBeInTheDocument();
  });
});

describe("voice shortcut persistence", () => {
  it("is off until set, then survives a remount through localStorage", () => {
    const first = render(
      <VoiceSettingsProvider>
        <ProviderHarness />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Saved shortcut")).toHaveTextContent("null");

    const card = within(openPopover()).getByTestId("voice-shortcut-card");
    fireEvent.click(within(card).getByRole("button", { name: "Set" }));
    press({ key: "R", code: "KeyR", ctrlKey: true, shiftKey: true });

    const expected: VoiceShortcut = { code: "KeyR", key: "R", ctrl: true, alt: false, shift: true, meta: false };
    expect(JSON.parse(localStorage.getItem("aa:voice-settings")!).voiceShortcut).toEqual(expected);
    expect(screen.getByLabelText("Saved shortcut")).toHaveTextContent(JSON.stringify(expected));
    first.unmount();

    render(
      <VoiceSettingsProvider>
        <ProviderHarness />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Saved shortcut")).toHaveTextContent(JSON.stringify(expected));
  });

  it("reads a missing or malformed stored binding as off", () => {
    localStorage.setItem("aa:voice-settings", JSON.stringify({ voiceShortcut: "F8" }));
    const first = render(
      <VoiceSettingsProvider>
        <ProviderHarness />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Saved shortcut")).toHaveTextContent("null");
    first.unmount();

    localStorage.setItem("aa:voice-settings", JSON.stringify({ continueListeningEnabled: true }));
    render(
      <VoiceSettingsProvider>
        <ProviderHarness />
      </VoiceSettingsProvider>,
    );
    expect(screen.getByLabelText("Saved shortcut")).toHaveTextContent("null");
  });
});
