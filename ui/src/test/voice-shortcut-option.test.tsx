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

const baseProps = {
  speakBackEnabled: false,
  speakBackPending: false,
  onSpeakBackChange: () => {},
  continueListeningEnabled: false,
  onContinueListeningChange: () => {},
  autoSubmitEnabled: false,
  onAutoSubmitChange: () => {},
  autoSubmitSensitivity: "balanced" as const,
  onAutoSubmitSensitivityChange: () => {},
  inputDeviceId: "",
  onInputDeviceChange: () => {},
};

function renderOptions(props: {
  voiceShortcut?: VoiceShortcut | null;
  onVoiceShortcutChange?: (shortcut: VoiceShortcut | null) => void;
} = {}) {
  return render(
    <VoiceRecordingOptions
      {...baseProps}
      voiceShortcut={props.voiceShortcut ?? null}
      onVoiceShortcutChange={props.onVoiceShortcutChange ?? (() => {})}
    />,
  );
}

function openOptions() {
  fireEvent.click(screen.getByRole("button", { name: "Voice options" }));
  return screen.getByRole("dialog");
}

/** Keys land on the focused control, as they would in a browser, not on the window. */
function press(init: KeyboardEventInit) {
  fireEvent.keyDown(document.activeElement ?? document.body, init);
}

function keycaps(root: HTMLElement): string[] {
  return Array.from(root.querySelectorAll("kbd")).map((cap) => cap.textContent ?? "");
}

/** The composer's arrangement: settings from the provider, the panel editing them. */
function ProviderHarness() {
  const { settings, update } = useVoiceSettings();
  return (
    <>
      <output aria-label="Saved shortcut">{JSON.stringify(settings.voiceShortcut)}</output>
      <VoiceRecordingOptions
        {...baseProps}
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

describe("Voice options shortcut row", () => {
  it("opens as a modal laid out in two columns on desktop, the shortcut beside the toggles", () => {
    renderOptions();
    const dialog = openOptions();
    // Modal: the rest of the page, the gear included, leaves the accessibility tree.
    expect(screen.queryByRole("button", { name: "Voice options" })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("heading", { name: "Voice options" })).toBeInTheDocument();
    expect(within(dialog).getByTestId("voice-options-body")).toHaveAttribute("data-layout", "two-column");
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeInTheDocument();

    const row = within(dialog).getByRole("group", { name: "Shortcut" });
    expect(row).toHaveAttribute("data-testid", "voice-shortcut-option");
    expect(within(row).getByTestId("voice-shortcut-binding")).toHaveTextContent("Not set");
    expect(within(row).getByRole("button", { name: "Set" })).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();
    // The existing options are untouched.
    expect(within(dialog).getByRole("checkbox", { name: "Continue listening" })).toBeInTheDocument();
    expect(within(dialog).getByRole("checkbox", { name: "Auto send" })).toBeInTheDocument();
  });

  it("closes on Escape and on the close control when not capturing", () => {
    renderOptions();
    openOptions();
    press({ key: "Escape", code: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    const dialog = openOptions();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("captures the next key and saves it", () => {
    const onVoiceShortcutChange = vi.fn();
    renderOptions({ onVoiceShortcutChange });
    const row = within(openOptions()).getByRole("group", { name: "Shortcut" });

    fireEvent.click(within(row).getByRole("button", { name: "Set" }));
    expect(within(row).getByTestId("voice-shortcut-binding")).toHaveTextContent("Press the key or chord…");
    expect(within(row).getByRole("button", { name: "Cancel" })).toBeInTheDocument();

    // A modifier on its own keeps waiting for the key that completes the chord.
    press({ key: "Control", code: "ControlLeft", ctrlKey: true });
    expect(onVoiceShortcutChange).not.toHaveBeenCalled();
    expect(within(row).getByTestId("voice-shortcut-binding")).toHaveTextContent("Press the key or chord…");

    press({ key: "F8", code: "F8" });
    expect(onVoiceShortcutChange).toHaveBeenCalledWith(F8);
    expect(within(row).getByTestId("voice-shortcut-binding")).not.toHaveTextContent("Press the key");
    expect(within(row).getByRole("button", { name: "Set" })).toBeInTheDocument();
    // The panel survived the capture.
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("renders a saved chord as key caps joined by a plus, with Change and Clear", () => {
    const onVoiceShortcutChange = vi.fn();
    renderOptions({
      voiceShortcut: { code: "F1", key: "F1", ctrl: true, alt: false, shift: false, meta: false },
      onVoiceShortcutChange,
    });
    const row = within(openOptions()).getByRole("group", { name: "Shortcut" });
    expect(keycaps(row)).toEqual(["Ctrl", "F1"]);
    // "Ctrl + F1", not "Ctrl F1": one plus between the two caps.
    expect(within(row).getAllByTestId("voice-shortcut-plus")).toHaveLength(1);
    expect(within(row).getByTestId("voice-shortcut-plus")).toHaveTextContent("+");
    expect(within(row).getByRole("button", { name: "Change" })).toBeInTheDocument();

    fireEvent.click(within(row).getByRole("button", { name: "Clear" }));
    expect(onVoiceShortcutChange).toHaveBeenCalledWith(null);
  });

  it("shows a single key without a separator", () => {
    renderOptions({ voiceShortcut: F8 });
    const row = within(openOptions()).getByRole("group", { name: "Shortcut" });
    expect(keycaps(row)).toEqual(["F8"]);
    expect(within(row).queryByTestId("voice-shortcut-plus")).not.toBeInTheDocument();
  });

  it("cancels a capture on Escape without closing the panel", () => {
    const onVoiceShortcutChange = vi.fn();
    renderOptions({ onVoiceShortcutChange });
    const row = within(openOptions()).getByRole("group", { name: "Shortcut" });

    fireEvent.click(within(row).getByRole("button", { name: "Set" }));
    press({ key: "Escape", code: "Escape" });

    expect(onVoiceShortcutChange).not.toHaveBeenCalled();
    expect(within(row).getByTestId("voice-shortcut-binding")).toHaveTextContent("Not set");
    expect(within(row).getByRole("button", { name: "Set" })).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("refuses a bare letter, says why, and keeps listening for a better one", () => {
    const onVoiceShortcutChange = vi.fn();
    renderOptions({ onVoiceShortcutChange });
    const row = within(openOptions()).getByRole("group", { name: "Shortcut" });

    fireEvent.click(within(row).getByRole("button", { name: "Set" }));
    press({ key: "r", code: "KeyR" });

    expect(onVoiceShortcutChange).not.toHaveBeenCalled();
    expect(within(row).getByRole("status")).toHaveTextContent(/R on its own would fire while you type/);
    expect(within(row).getByTestId("voice-shortcut-binding")).toHaveTextContent("Press the key or chord…");

    press({ key: "F9", code: "F9" });
    expect(onVoiceShortcutChange).toHaveBeenCalledWith({ ...F8, code: "F9", key: "F9" });
    expect(within(row).getByRole("status")).toHaveTextContent("");
  });

  it("refuses a browser-owned chord with the reason", () => {
    const onVoiceShortcutChange = vi.fn();
    renderOptions({ onVoiceShortcutChange });
    const row = within(openOptions()).getByRole("group", { name: "Shortcut" });

    fireEvent.click(within(row).getByRole("button", { name: "Set" }));
    press({ key: "t", code: "KeyT", ctrlKey: true });

    expect(onVoiceShortcutChange).not.toHaveBeenCalled();
    expect(within(row).getByRole("status")).toHaveTextContent(/Ctrl\+T belongs to the browser/);
  });

  it("is not rendered on mobile, where the panel is a single column", () => {
    device.mobile = true;
    renderOptions();
    const dialog = openOptions();
    expect(within(dialog).queryByTestId("voice-shortcut-option")).not.toBeInTheDocument();
    expect(within(dialog).getByTestId("voice-options-body")).toHaveAttribute("data-layout", "single");
    expect(within(dialog).getByRole("checkbox", { name: "Continue listening" })).toBeInTheDocument();
  });

  it("is not rendered on a touch-only device", () => {
    device.finePointer = false;
    renderOptions();
    expect(within(openOptions()).queryByTestId("voice-shortcut-option")).not.toBeInTheDocument();
  });

  it("is not rendered where nothing can save it", () => {
    render(<VoiceRecordingOptions {...baseProps} />);
    expect(within(openOptions()).queryByTestId("voice-shortcut-option")).not.toBeInTheDocument();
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

    const row = within(openOptions()).getByRole("group", { name: "Shortcut" });
    fireEvent.click(within(row).getByRole("button", { name: "Set" }));
    press({ key: "R", code: "KeyR", ctrlKey: true, shiftKey: true });

    const expected: VoiceShortcut = { code: "KeyR", key: "R", ctrl: true, alt: false, shift: true, meta: false };
    expect(JSON.parse(localStorage.getItem("aa:voice-settings")!).voiceShortcut).toEqual(expected);
    expect(screen.getByLabelText("Saved shortcut", { selector: "output" })).toHaveTextContent(JSON.stringify(expected));
    expect(keycaps(row)).toEqual(["Ctrl", "Shift", "R"]);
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
