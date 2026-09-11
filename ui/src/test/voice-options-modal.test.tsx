/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AudioRecorder } from "@/components/chat/AudioRecorder";
import { isDialogOpen } from "@/hooks/useVoiceShortcut";
import type { AudioRecorderControls, AudioRecorderState, RecorderPhase } from "@/hooks/useAudioRecorder";

function controls(): AudioRecorderControls {
  return {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => null),
    pause: vi.fn(async () => {}),
    resume: vi.fn(),
    cancel: vi.fn(),
    restore: vi.fn(),
    setInputDevice: vi.fn(),
    setSending: vi.fn(),
    setWaiting: vi.fn(),
    setIdle: vi.fn(),
  };
}

function recorderState(phase: RecorderPhase): AudioRecorderState {
  return { phase, elapsed: 3, waveform: null, streaming: false };
}

function renderRecorder(phase: RecorderPhase, recorderControls = controls()) {
  const view = render(
    <AudioRecorder
      state={recorderState(phase)}
      controls={recorderControls}
      onSend={vi.fn()}
      onCancel={vi.fn()}
      sendDisabled={false}
      speakBackEnabled={false}
      speakBackPending={false}
      onSpeakBackChange={vi.fn()}
      continueListeningEnabled={false}
      onContinueListeningChange={vi.fn()}
      autoSubmitEnabled={false}
      onAutoSubmitChange={vi.fn()}
      autoSubmitSensitivity="balanced"
      onAutoSubmitSensitivityChange={vi.fn()}
      inputDeviceId=""
      onInputDeviceChange={vi.fn()}
      voiceShortcut={null}
      onVoiceShortcutChange={vi.fn()}
    />,
  );
  return { ...view, recorderControls };
}

function openOptions() {
  fireEvent.click(screen.getByRole("button", { name: "Voice options" }));
  return screen.getByRole("dialog");
}

function closeOptions(dialog: HTMLElement) {
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
}

const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  if (originalScrollIntoView) {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: originalScrollIntoView,
    });
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
});

describe("Voice options modal and the recorder", () => {
  it("pauses a recording in progress when it opens", () => {
    const { recorderControls } = renderRecorder("recording");
    expect(isDialogOpen()).toBe(false);

    openOptions();

    expect(recorderControls.pause).toHaveBeenCalledOnce();
    expect(recorderControls.resume).not.toHaveBeenCalled();
    // The shortcut listener's rule sees this modal as a dialog.
    expect(isDialogOpen()).toBe(true);
  });

  it("resumes that recording when it closes", () => {
    const { recorderControls } = renderRecorder("recording");
    const dialog = openOptions();
    expect(recorderControls.pause).toHaveBeenCalledOnce();

    closeOptions(dialog);

    expect(recorderControls.resume).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(isDialogOpen()).toBe(false);
  });

  it("resumes on Escape as well", () => {
    const { recorderControls } = renderRecorder("recording");
    openOptions();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape", code: "Escape" });
    expect(recorderControls.resume).toHaveBeenCalledOnce();
  });

  it.each(["waiting", "sending", "listening", "warming"] as RecorderPhase[])(
    "leaves the recorder alone when nothing is being captured (%s)",
    (phase) => {
      const { recorderControls } = renderRecorder(phase);
      const dialog = openOptions();
      closeOptions(dialog);
      expect(recorderControls.pause).not.toHaveBeenCalled();
      expect(recorderControls.resume).not.toHaveBeenCalled();
    },
  );

  it("does not resume a pause the user made themselves", () => {
    const { recorderControls } = renderRecorder("paused");
    const dialog = openOptions();
    closeOptions(dialog);
    expect(recorderControls.pause).not.toHaveBeenCalled();
    expect(recorderControls.resume).not.toHaveBeenCalled();
  });

  it("puts the microphone selector in the shortcut column", async () => {
    const originalMediaDevices = navigator.mediaDevices;
    const devices = [
      { deviceId: "a", groupId: "ga", kind: "audioinput", label: "Desk microphone", toJSON: () => ({}) },
      { deviceId: "b", groupId: "gb", kind: "audioinput", label: "Headset", toJSON: () => ({}) },
    ] as MediaDeviceInfo[];
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: vi.fn(async () => devices),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    try {
      renderRecorder("recording");
      const dialog = openOptions();
      const microphone = await within(dialog).findByRole("region", { name: "Microphone" });
      const body = within(dialog).getByTestId("voice-options-body");
      expect(body).toHaveAttribute("data-layout", "two-column");
      // The right column is the body's second child; the toggles are the first.
      const [toggles, side] = Array.from(body.children);
      expect(within(toggles as HTMLElement).getByRole("checkbox", { name: "Auto send" })).toBeInTheDocument();
      expect(side).toContainElement(microphone);
    } finally {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: originalMediaDevices,
      });
    }
  });
});
