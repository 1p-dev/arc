import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AudioRecorder } from "@/components/chat/AudioRecorder";
import { getLedLaneGeometry, ledLaneColour } from "@/lib/led-lane-meter";
import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import {
  SPEAK_BACK_SPINNER_DELAY_MS,
  SpeakBackButton,
} from "@/components/chat/SpeakBackButton";
import type { AudioRecorderControls } from "@/hooks/useAudioRecorder";
import {
  createAudioBandGain,
  AUDIO_LEVEL_HISTORY_BARS,
  getAudioLevelHistoryLayout,
} from "@/lib/audio-level-history";

function controls(): AudioRecorderControls {
  return {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => null),
    pause: vi.fn(),
    resume: vi.fn(),
    cancel: vi.fn(),
    restore: vi.fn(),
    setInputDevice: vi.fn(),
    setSending: vi.fn(),
    setWaiting: vi.fn(),
    setIdle: vi.fn(),
  };
}

const defaultInputDeviceProps = {
  inputDeviceId: "",
  onInputDeviceChange: () => {},
};

function mediaDevice(
  kind: MediaDeviceKind,
  deviceId: string,
  label: string,
): MediaDeviceInfo {
  return {
    deviceId,
    groupId: `group-${deviceId}`,
    kind,
    label,
    toJSON: () => ({}),
  };
}

const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (originalScrollIntoView) {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: originalScrollIntoView,
    });
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
});

describe("AudioRecorder mode controls", () => {
  it("groups recorder behaviour behind one options button", () => {
    const recorderControls = controls();
    const onSpeakBackChange = vi.fn();
    const onContinueListeningChange = vi.fn();
    const onAutoSubmitChange = vi.fn();
    const onAutoSubmitSensitivityChange = vi.fn();
    const onSend = vi.fn();

    render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{ phase: "recording", elapsed: 4, waveform: null, streaming: false }}
        controls={recorderControls}
        onSend={onSend}
        onCancel={vi.fn()}
        sendDisabled={false}
        speakBackEnabled
        speakBackPending={false}
        onSpeakBackChange={onSpeakBackChange}
        continueListeningEnabled
        onContinueListeningChange={onContinueListeningChange}
        autoSubmitEnabled={false}
        onAutoSubmitChange={onAutoSubmitChange}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={onAutoSubmitSensitivityChange}
      />,
    );

    const options = screen.getByRole("button", { name: "Voice options" });
    const send = screen.getByRole("button", { name: "Send recording" });
    const row = screen.getByTestId("audio-recorder-row");

    expect(row).toHaveClass("h-9");
    expect(row).not.toHaveClass("border", "bg-card");
    expect(within(screen.getByRole("group", { name: "Voice recording options" }))
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label")))
      .toEqual(["Voice options", "Send recording"]);
    expect(options.querySelector("svg")).not.toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Speak back" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("recorder-activity-indicator")).not.toBeInTheDocument();
    expect(screen.getByTestId("recorder-elapsed")).toHaveClass("mr-2", "opacity-100", "ml-0");
    // Resuming slides the timer back in step with the collapsing Resume control while
    // it is still invisible, then fades it in: it never flies out from behind the button.
    // Same bezier as Tailwind's ease-out on the Resume control: CSS's own ease-out is
    // a different curve and put the slide out of step, wobbling the meter's width.
    expect(screen.getByTestId("recorder-elapsed").style.transition)
      .toBe("margin-left 200ms cubic-bezier(0, 0, 0.2, 1), opacity 150ms cubic-bezier(0, 0, 0.2, 1) 200ms");
    // Continue Listening is on, so the action keeps its exit title, but audio is
    // captured, so it stays the destructive trash.
    const cancel = screen.getByRole("button", { name: "Exit Continue Listening" });
    expect(within(cancel).getByTestId("cancel-recording-icon")).toBeInTheDocument();
    expect(cancel).toHaveClass("text-destructive");

    fireEvent.click(screen.getByRole("button", { name: "Pause recording" }));
    expect(recorderControls.pause).toHaveBeenCalledOnce();

    // Clicking the meter itself pauses too.
    const meter = screen.getByTestId("recorder-meter");
    expect(meter).toHaveClass("cursor-pointer");
    expect(meter).toHaveAttribute("title", "Pause recording");
    fireEvent.click(meter);
    expect(recorderControls.pause).toHaveBeenCalledTimes(2);

    fireEvent.click(options);
    // The options panel is modal: opening it over a live recording pauses the
    // recorder too (the phase here is pinned to "recording", so it counts).
    expect(recorderControls.pause).toHaveBeenCalledTimes(3);
    // The dialog is fixed-centred; on a short viewport it scrolls instead of clipping.
    const optionsDialog = screen.getByTestId("voice-options-dialog");
    expect(optionsDialog).toHaveClass("max-h-[calc(100dvh-2rem)]");
    expect(optionsDialog.querySelector(".overflow-y-auto")).toHaveClass("scrollbar-none", "overscroll-contain");
    const speakBack = screen.getByRole("checkbox", { name: "Speak back" });
    const continueListening = screen.getByRole("checkbox", { name: "Continue listening" });
    const auto = screen.getByRole("checkbox", { name: "Auto send" });
    expect(speakBack).toBeChecked();
    expect(continueListening).toBeChecked();
    expect(auto).not.toBeChecked();
    expect(auto).toHaveClass("border-[hsl(var(--switch-off))]");
    expect(screen.queryByRole("group", { name: "Pause before sending" }))
      .not.toBeInTheDocument();

    fireEvent.click(speakBack);
    fireEvent.click(continueListening);
    fireEvent.click(auto);
    fireEvent.click(send);
    expect(onSpeakBackChange).toHaveBeenCalledWith(false);
    expect(onContinueListeningChange).toHaveBeenCalledWith(false);
    expect(onAutoSubmitChange).toHaveBeenCalledWith(true);
    expect(onSend).toHaveBeenCalledOnce();
  });

  it("explains the options button and includes Auto send timing in its panel", async () => {
    const onAutoSubmitSensitivityChange = vi.fn();
    render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{ phase: "recording", elapsed: 1, waveform: null, streaming: false }}
        controls={controls()}
        onSend={vi.fn()}
        onCancel={vi.fn()}
        sendDisabled={false}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled={false}
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={onAutoSubmitSensitivityChange}
      />,
    );

    const options = screen.getByRole("button", { name: "Voice options" });
    fireEvent.focus(options);
    await waitFor(() => {
      expect(screen.getAllByText("Choose how voice input and spoken replies behave.").length)
        .toBeGreaterThan(0);
    });
    fireEvent.click(options);
    expect(screen.getAllByText("Choose how voice input and spoken replies behave.").length).toBeGreaterThan(0);
    expect(screen.getByText("Have the agent read replies aloud.")).toBeInTheDocument();
    expect(screen.getByText("Listen again after every agent reply.")).toBeInTheDocument();
    expect(screen.getByText("Send after you pause (pauses if you edit).")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Pause before sending" })).toBeInTheDocument();
    // The panel is a centred modal now, not an arrowed popover.
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    expect(screen.getByRole("button", { name: "Balanced" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Quick" }));
    expect(onAutoSubmitSensitivityChange).toHaveBeenCalledWith("quick");
  });

  it("can hide Speak Back without hiding voice message options", () => {
    render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{ phase: "recording", elapsed: 1, waveform: null, streaming: false }}
        controls={controls()}
        onSend={vi.fn()}
        onCancel={vi.fn()}
        sendDisabled={false}
        hideSpeakBack
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled={false}
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled={false}
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Voice options" }));
    expect(screen.queryByRole("checkbox", { name: "Speak back" })).not.toBeInTheDocument();
    expect(screen.queryByText(/spoken replies|read replies aloud/i)).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Continue listening" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Auto send" })).toBeInTheDocument();
    // The recorder row sits behind the modal, so it is hidden from the tree.
    expect(screen.getByRole("button", { name: "Send recording", hidden: true })).toBeInTheDocument();
  });

  it("shows the microphone selector at the bottom when multiple inputs are available", async () => {
    const originalMediaDevices = navigator.mediaDevices;
    const onInputDeviceChange = vi.fn();
    const enumerateDevices = vi.fn(async () => [
      mediaDevice("audioinput", "default", "Default - Desk microphone"),
      mediaDevice("audioinput", "communications", "Communications - Desk microphone"),
      mediaDevice("audioinput", "desk-mic", "Desk microphone"),
      mediaDevice("audioinput", "headset-mic", "Headset microphone"),
      mediaDevice("audiooutput", "speakers", "Speakers"),
    ]);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    try {
      render(
        <AudioRecorder
          state={{ phase: "recording", elapsed: 1, waveform: null, streaming: false }}
          controls={controls()}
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
          inputDeviceId="desk-mic"
          onInputDeviceChange={onInputDeviceChange}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Voice options" }));
      const selector = await screen.findByRole("combobox", { name: "Microphone" });
      expect(selector).toHaveTextContent("Desk microphone");
      expect(screen.getByText("Applies straight away to dictation and voice notes.")).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Microphone" })).toHaveClass(
        "animate-in",
        "slide-in-from-bottom-2",
        "duration-200",
        "motion-reduce:animate-none",
      );

      fireEvent.keyDown(selector, { key: "ArrowDown" });
      fireEvent.click(await screen.findByRole("option", { name: "Headset microphone" }));
      expect(onInputDeviceChange).toHaveBeenCalledWith("headset-mic");
    } finally {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: originalMediaDevices,
      });
    }
  });

  it("hides the microphone selector when only one real input is available", async () => {
    const originalMediaDevices = navigator.mediaDevices;
    const enumerateDevices = vi.fn(async () => [
      mediaDevice("audioinput", "default", "Default - Desk microphone"),
      mediaDevice("audioinput", "desk-mic", "Desk microphone"),
    ]);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    try {
      render(
        <AudioRecorder
          {...defaultInputDeviceProps}
          state={{ phase: "recording", elapsed: 1, waveform: null, streaming: false }}
          controls={controls()}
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
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Voice options" }));
      await waitFor(() => expect(enumerateDevices).toHaveBeenCalledOnce());
      expect(screen.queryByRole("combobox", { name: "Microphone" })).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: originalMediaDevices,
      });
    }
  });

  it("keeps the Speak back pending indicator inside the checkbox footprint", () => {
    render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{ phase: "recording", elapsed: 1, waveform: null, streaming: false }}
        controls={controls()}
        onSend={vi.fn()}
        onCancel={vi.fn()}
        sendDisabled
        speakBackEnabled
        speakBackPending
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled={false}
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled={false}
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Voice options" }));
    const checkbox = screen.getByRole("checkbox", { name: "Speak back" });
    expect(checkbox).toBeDisabled();
    expect(checkbox).toHaveClass("invisible");
    const pendingSlot = checkbox.parentElement;
    expect(pendingSlot).toHaveClass("relative", "h-5", "w-5", "shrink-0");
    expect(pendingSlot?.querySelector(".animate-spin")).not.toBeNull();
  });

  it("offers a close action, not a destructive one, while the microphone warms up", async () => {
    const recorderControls = controls();
    const onCancel = vi.fn();

    render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{ phase: "warming", elapsed: 0, waveform: null, streaming: false }}
        controls={recorderControls}
        onSend={vi.fn()}
        onCancel={onCancel}
        sendDisabled={false}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled={false}
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Voice options" }));
    expect(screen.getByRole("checkbox", { name: "Auto send" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Continue listening" })).not.toBeChecked();
    // The recorder row sits behind the modal, so it is hidden from the tree.
    expect(screen.getByRole("button", { name: "Send recording", hidden: true })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Pause recording", hidden: true })).toBeDisabled();
    expect(screen.getByTestId("recorder-activity-indicator")).toBeInTheDocument();
    // Nothing has been captured yet, so the action closes rather than deletes.
    const cancel = screen.getByRole("button", { name: "Close recorder", hidden: true });
    expect(within(cancel).getByTestId("close-recorder-icon")).toBeInTheDocument();
    expect(within(cancel).queryByTestId("cancel-recording-icon")).not.toBeInTheDocument();
    expect(cancel).not.toHaveClass("text-destructive");

    fireEvent.focus(cancel);
    await waitFor(() => {
      expect(screen.getAllByText(/close the recorder\. nothing has been recorded yet/i).length)
        .toBeGreaterThan(0);
    });

    fireEvent.click(cancel);
    expect(recorderControls.cancel).toHaveBeenCalledOnce();
    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
  });

  it("draws discard as an outlined destructive circle as big as Send once audio is captured", () => {
    const props = {
      ...defaultInputDeviceProps,
      controls: controls(),
      onSend: vi.fn(),
      onCancel: vi.fn(),
      sendDisabled: false,
      speakBackEnabled: false,
      speakBackPending: false,
      onSpeakBackChange: vi.fn(),
      continueListeningEnabled: false,
      onContinueListeningChange: vi.fn(),
      autoSubmitEnabled: false,
      onAutoSubmitChange: vi.fn(),
      autoSubmitSensitivity: "balanced" as const,
      onAutoSubmitSensitivityChange: vi.fn(),
    };
    const { rerender } = render(
      <AudioRecorder {...props} state={{ phase: "recording", elapsed: 4, waveform: null, streaming: false }} />,
    );

    const cancel = screen.getByRole("button", { name: "Cancel recording" });
    const send = screen.getByRole("button", { name: "Send recording" });
    // Same hit target as Send: both buttons share the recorder's action size.
    const hitSize = ["h-8", "w-8", "min-h-[36px]", "min-w-[36px]", "rounded-full"];
    expect(cancel).toHaveClass(...hitSize);
    expect(send).toHaveClass(...hitSize);
    // A visible destructive outline and tint, not a transparent icon, with Send's 16px icon.
    expect(cancel).toHaveClass("border", "border-destructive", "bg-destructive/10", "text-destructive");
    expect(within(cancel).getByTestId("cancel-recording-icon")).toHaveClass("h-4", "w-4");
    expect(within(cancel).getByTestId("cancel-recording-icon")).not.toHaveClass("h-3.5");
    expect(send.querySelector("svg")).toHaveClass("h-4", "w-4");

    // Before anything is captured the control only closes the recorder, so it stays muted.
    rerender(
      <AudioRecorder {...props} state={{ phase: "warming", elapsed: 0, waveform: null, streaming: false }} />,
    );
    const close = screen.getByRole("button", { name: "Close recorder" });
    expect(close).toHaveClass(...hitSize, "text-muted-foreground");
    for (const destructive of ["border", "border-destructive", "bg-destructive/10", "text-destructive"]) {
      expect(close).not.toHaveClass(destructive);
    }
    expect(within(close).getByTestId("close-recorder-icon")).toHaveClass("h-4", "w-4");
  });

  it("resumes a paused recording and still allows it to be sent", () => {
    const recorderControls = controls();

    render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{
          phase: "paused",
          elapsed: 8,
          waveform: null,
          streaming: false,
          durability: "saved",
        }}
        controls={recorderControls}
        onSend={vi.fn()}
        onCancel={vi.fn()}
        sendDisabled={false}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled={false}
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
      />,
    );

    const resume = screen.getByRole("button", { name: "Resume recording" });
    expect(resume).toHaveClass(
      "bg-accent",
      "text-foreground",
      "mr-1",
      "w-[124px]",
      "justify-start",
      "px-2.5",
      "duration-200",
      "motion-reduce:transition-none",
    );
    expect(resume).not.toHaveClass("bg-primary");
    expect(resume).toHaveTextContent(/Resume\s*0:08/);
    expect(resume).not.toHaveAttribute("aria-pressed");
    expect(screen.getByTestId("resume-content")).toHaveClass(
      "max-w-[5rem]",
      "translate-x-0",
      "opacity-100",
    );
    expect(within(resume).getByText("0:08")).toHaveClass(
      "font-medium",
      "tabular-nums",
      "text-muted-foreground",
    );
    expect(screen.getByTestId("pause-resume-icon").querySelectorAll("svg")).toHaveLength(1);
    expect(resume.querySelector("svg.fill-current")).not.toBeNull();
    expect(screen.queryByTestId("recorder-activity-indicator")).not.toBeInTheDocument();
    // The meter stays mounted and frozen; the hidden timer slides under the
    // expanded Resume control so the meter keeps its width, and the checkpoint
    // announcement sits over the bars.
    expect(screen.getByTestId("recorder-elapsed")).toHaveClass("opacity-0", "-ml-[92px]");
    expect(screen.getByTestId("recorder-elapsed")).toHaveAttribute("aria-hidden", "true");
    const canvas = screen.getByTestId("recorder-meter").querySelector("canvas");
    expect(canvas).toHaveClass("opacity-40");
    // Clicking the frozen meter resumes.
    const meter = screen.getByTestId("recorder-meter");
    expect(meter).toHaveClass("cursor-pointer");
    expect(meter).toHaveAttribute("title", "Resume recording");
    fireEvent.click(meter);
    expect(recorderControls.resume).toHaveBeenCalledOnce();
    // Paused: the timer hides at once, and its slide runs in step with the expanding
    // Resume control, so the meter's width never changes and the control slides over it.
    expect(screen.getByTestId("recorder-elapsed").style.transition)
      .toBe("margin-left 200ms cubic-bezier(0, 0, 0.2, 1), opacity 0s");
    expect(screen.getByRole("button", { name: "Send recording" })).toBeEnabled();
    // The announcement sits on its own layer on the row, placed from the controls'
    // settled widths, so the Resume control's animation cannot move it.
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Paused · Saved on this device");
    expect(status).toHaveClass("absolute", "inset-y-0", "pointer-events-none", "z-[5]");
    expect(screen.getByTestId("audio-recorder-row")).toContainElement(status);
    expect(screen.getByTestId("recorder-meter")).not.toContainElement(status);
    expect(status.style.getPropertyValue("--status-left")).toBe("172px");
    expect(status.style.getPropertyValue("--status-right")).toBe("80px");
    expect(screen.getByRole("group", { name: "Voice recording options" })).toHaveClass("z-10");

    fireEvent.click(resume);
    expect(recorderControls.resume).toHaveBeenCalledTimes(2);
  });

  it("shows when a paused recording is still being saved", () => {
    render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{
          phase: "paused",
          elapsed: 8,
          waveform: null,
          streaming: false,
          durability: "saving",
        }}
        controls={controls()}
        onSend={vi.fn()}
        onCancel={vi.fn()}
        sendDisabled={false}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled={false}
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("Saving recording...");
    // The pill reserves the final label's width from the start, so it cannot re-centre
    // (and appear to bounce left) when "Saving..." becomes "Paused · Saved on this device".
    const reserve = screen.getByTestId("recorder-checkpoint-pill").querySelector("[aria-hidden]");
    expect(reserve).toHaveTextContent("Paused · Saved on this device");
    expect(reserve).toHaveClass("invisible", "col-start-1", "row-start-1");
    expect(screen.getByTestId("recorder-checkpoint-pill")).toHaveClass("grid");
    expect(screen.getByRole("button", { name: "Resume recording" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send recording" })).toBeDisabled();
  });

  it("shows a recovered recording with playback and deletion controls", () => {
    render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{
          phase: "recovered",
          elapsed: 205,
          waveform: null,
          streaming: false,
          durability: "saved",
          playbackUrl: "blob:recovered-recording",
          jobId: "voice-job",
        }}
        controls={controls()}
        onSend={vi.fn()}
        onCancel={vi.fn()}
        sendDisabled={false}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled={false}
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(
      "Recovered recording · Saved on this device",
    );
    expect(screen.getByRole("button", { name: "Play recovered recording" }))
      .toHaveTextContent(/Play\s*3:25/);
    expect(screen.getByRole("button", { name: "Delete saved recording" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send recovered recording" })).toBeEnabled();
  });

  it("shows the storage error instead of claiming a recovered recording is saved", () => {
    render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{
          phase: "recovered",
          elapsed: 205,
          waveform: null,
          streaming: false,
          durability: "error",
          durabilityError: "This browser couldn’t delete the saved recording. It is still available here.",
          playbackUrl: "blob:recovered-recording",
          jobId: "voice-job",
        }}
        controls={controls()}
        onSend={vi.fn()}
        onCancel={vi.fn()}
        sendDisabled={false}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled={false}
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("couldn’t delete");
    expect(screen.getByRole("status")).not.toHaveTextContent("Saved on this device");
  });

  it("keeps a recovered recording visible when durable deletion fails", async () => {
    let rejectDelete: ((error: Error) => void) | undefined;
    const recorderControls = controls();
    recorderControls.cancel = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectDelete = reject;
    }));
    const onCancel = vi.fn();
    render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{
          phase: "recovered",
          elapsed: 205,
          waveform: null,
          streaming: false,
          durability: "saved",
          playbackUrl: "blob:recovered-recording",
          jobId: "voice-job",
        }}
        controls={recorderControls}
        onSend={vi.fn()}
        onCancel={onCancel}
        sendDisabled={false}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled={false}
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Delete saved recording" }));
    expect(screen.getByRole("button", { name: "Deleting recording" })).toBeDisabled();
    await act(async () => rejectDelete?.(new Error("IndexedDB delete failed")));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Delete saved recording" })).toBeEnabled();
    });
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Send recovered recording" })).toBeEnabled();
  });

  it("keeps mode exits visible while waiting for the agent reply", async () => {
    const recorderControls = controls();
    const onCancel = vi.fn();

    render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{ phase: "waiting", elapsed: 0, waveform: null, streaming: false }}
        controls={recorderControls}
        onSend={vi.fn()}
        onCancel={onCancel}
        sendDisabled={false}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
      />,
    );

    expect(screen.getByTestId("audio-recorder-row")).toHaveAttribute(
      "data-recorder-phase",
      "waiting",
    );
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for agent");
    fireEvent.click(screen.getByRole("button", { name: "Voice options" }));
    expect(screen.getByRole("checkbox", { name: "Continue listening" })).toBeChecked();
    // The recorder row sits behind the modal, so it is hidden from the tree.
    expect(screen.getByRole("button", { name: "Pause recording", hidden: true })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send recording", hidden: true })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Exit Continue Listening", hidden: true }));
    expect(recorderControls.cancel).toHaveBeenCalledOnce();
    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
  });

  it("keeps the recorder controls mounted while audio is being submitted", () => {
    render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{ phase: "sending", elapsed: 3, waveform: null, streaming: false }}
        controls={controls()}
        onSend={vi.fn()}
        onCancel={vi.fn()}
        sendDisabled={false}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
      />,
    );

    expect(screen.getByTestId("audio-recorder-row")).toHaveAttribute(
      "data-recorder-phase",
      "sending",
    );
    expect(screen.getByRole("status")).toHaveTextContent("Sending audio");
    expect(screen.getByRole("button", { name: "Exit Continue Listening" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Voice options" }));
    expect(screen.getByRole("checkbox", { name: "Continue listening" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send recording", hidden: true })).toBeDisabled();
  });

  it("shows the Sending… Tap to cancel sign during a voice-note pause and pauses without sending on tap", () => {
    const recorderControls = controls();
    recorderControls.cancelAutoSendCountdown = vi.fn(async () => {});
    const onSend = vi.fn();

    const { rerender } = render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{
          phase: "recording",
          elapsed: 4,
          waveform: null,
          streaming: false,
          autoSendCountdownActive: true,
        }}
        controls={recorderControls}
        onSend={onSend}
        onCancel={vi.fn()}
        sendDisabled={false}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled={false}
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
      />,
    );

    const sign = screen.getByTestId("recorder-sending-countdown");
    expect(sign).toHaveTextContent("Sending…");
    expect(sign).toHaveTextContent("Tap to cancel");
    expect(sign).toHaveClass("whitespace-nowrap");
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveTextContent("Sending…");
    // The hidden elapsed timer hides immediately and is hidden from screen readers.
    const elapsed = screen.getByTestId("recorder-elapsed");
    expect(elapsed).toHaveAttribute("aria-hidden", "true");
    expect(elapsed.style.transition).toContain("opacity 0s");
    // The overlay lets taps on the bars beside the sign reach the meter to pause.
    expect(sign.parentElement).toHaveClass("pointer-events-none");
    expect(sign).toHaveClass("pointer-events-auto");

    fireEvent.click(screen.getByTestId("recorder-meter"));
    expect(recorderControls.pause).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.click(sign);
    expect(recorderControls.cancelAutoSendCountdown).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();

    rerender(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{
          phase: "recording",
          elapsed: 4,
          waveform: null,
          streaming: false,
          autoSendCountdownActive: false,
        }}
        controls={recorderControls}
        onSend={onSend}
        onCancel={vi.fn()}
        sendDisabled={false}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled={false}
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("recorder-sending-countdown")).not.toBeInTheDocument();
  });
});

describe("SpeakBackButton", () => {
  it("delays its pending spinner so short chat hand-offs keep the speech icon", () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <SpeakBackButton enabled={false} pending onChange={vi.fn()} />,
    );
    const button = screen.getByRole("button", { name: "Speak back" });

    expect(button).toBeDisabled();
    expect(button).not.toHaveClass("disabled:opacity-60");
    expect(button.querySelector(".lucide-speech")).not.toBeNull();
    expect(button.querySelector(".animate-spin")).toBeNull();

    act(() => vi.advanceTimersByTime(SPEAK_BACK_SPINNER_DELAY_MS - 1));
    expect(button.querySelector(".lucide-speech")).not.toBeNull();

    act(() => vi.advanceTimersByTime(1));
    expect(button.querySelector(".animate-spin")).not.toBeNull();

    rerender(<SpeakBackButton enabled={false} pending={false} onChange={vi.fn()} />);
    expect(button.querySelector(".lucide-speech")).not.toBeNull();
    expect(button.querySelector(".animate-spin")).toBeNull();
  });

  it("uses the primary selected state and the rich composer tooltip", async () => {
    const onChange = vi.fn();
    render(<SpeakBackButton enabled pending={false} onChange={onChange} />);

    const button = screen.getByRole("button", { name: "Speak back" });
    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(button).toHaveClass("bg-primary", "text-primary-foreground");
    expect(button.querySelector(".lucide-speech")).not.toBeNull();

    fireEvent.focus(button);
    await waitFor(() => {
      expect(screen.getAllByText("Have the agent read back replies automatically").length)
        .toBeGreaterThan(0);
      expect(document.querySelector('svg[viewBox="0 -2 20 12"]')).not.toBeNull();
    });

    fireEvent.click(button);
    expect(onChange).toHaveBeenCalledWith(false);
  });
});

describe("ComposerActionTooltip", () => {
  it("renders an optional flag beside the panel title", async () => {
    render(
      <ComposerActionTooltip
        icon={<span aria-hidden="true">V</span>}
        title="Voice call"
        description="Start a live voice conversation with the agent."
        badge="Experimental"
      >
        <button type="button">Voice call</button>
      </ComposerActionTooltip>,
    );

    fireEvent.focus(screen.getByRole("button", { name: "Voice call" }));
    await waitFor(() => {
      expect(screen.getAllByText("Experimental").length).toBeGreaterThan(0);
    });
  });
});

describe("AudioRecorder history meter", () => {
  it("paints the history as a lane of LED cubes: a row per band, the committed bars sliding left of the growing live bar", () => {
    type Fill = { x: number; y: number; width: number; height: number; colour: string };
    const rects: Fill[] = [];
    const shapes: string[] = [];
    const context = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(function (this: { fillStyle: string }) {
        shapes.push(this.fillStyle);
      }),
      fillRect: vi.fn(function (this: { fillStyle: string }, x: number, y: number, width: number, height: number) {
        rects.push({ x, y, width, height, colour: this.fillStyle });
      }),
      fillStyle: "",
      globalAlpha: 1,
      globalCompositeOperation: "source-over",
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(context as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 60, height: 44 } as DOMRect);
    // Dark text, so a light page: no glow.
    vi.spyOn(window, "getComputedStyle").mockReturnValue({ color: "rgb(28, 28, 33)" } as unknown as CSSStyleDeclaration);
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const levels = new Float32Array(AUDIO_LEVEL_HISTORY_BARS);
    const bands = new Float32Array(AUDIO_LEVEL_HISTORY_BARS * 3);
    // The newest committed bar is all mid (a vowel); the one before it all treble (an "s").
    bands.set([0, 0.8, 0], bands.length - 3);
    bands.set([0, 0, 0.9], bands.length - 6);
    render(
      <AudioRecorder
        {...defaultInputDeviceProps}
        state={{
          phase: "recording",
          elapsed: 2,
          waveform: {
            levels, bands, bandPeak: new Float32Array(3), bandLive: new Float32Array([0.5, 0, 0]),
            commits: 40, bandGain: createAudioBandGain(), current: 0, barPeak: 0, live: 0, scrollPx: 2,
          },
          streaming: false,
        }}
        controls={controls()}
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
      />,
    );

    // The first paint frame scrolls two device pixels on top of the two already
    // scrolled, then paints the lane on whole pixels. The first paint is a still
    // one for the springs, so every stack stands where its level puts it.
    const layout = getAudioLevelHistoryLayout(60, 1, 4);
    const g = getLedLaneGeometry(44, 1);
    expect(layout.liveX).toBe(60 - 4);
    expect(layout.pitch).toBe(g.pitch);
    // Rows back to front are bass, mid and treble; each sits one depth step further left than the row behind.
    const cubesAt = (x: number, row: number) =>
      rects.filter((r) => r.x === x + (2 - row) * g.dx && r.width === g.cube && r.height > 1);
    // The vowel stands in the middle row only, the "s" in the front row only, the live bar's bass in the back row only.
    expect(cubesAt(layout.committedX(0), 1).length).toBeGreaterThan(0);
    expect(cubesAt(layout.committedX(0), 2)).toHaveLength(0);
    expect(cubesAt(layout.committedX(1), 2).length).toBeGreaterThan(0);
    expect(cubesAt(layout.committedX(1), 1)).toHaveLength(0);
    expect(cubesAt(layout.liveX, 0).length).toBeGreaterThan(0);
    // Each band wears its own colour, and every cube of a band is the same colour however tall or loud.
    const colourOf = (x: number, row: number) => cubesAt(x, row)[0].colour;
    expect(new Set([colourOf(layout.committedX(0), 1), colourOf(layout.committedX(1), 2), colourOf(layout.liveX, 0)]).size).toBe(3);
    expect(new Set(cubesAt(layout.committedX(0), 1).map((r) => r.colour)).size).toBe(1);
    // Each bar keeps the colour it came out in: the live bar's bass is that bar's colour.
    expect(colourOf(layout.liveX, 0)).toBe(`rgb(${ledLaneColour(0, false, 40).map(Math.round).join(",")})`);
    // Every cube face is on whole pixels, and silent cells still show their unlit floor pixels.
    expect(rects.every((r) => [r.x, r.y, r.width, r.height].every(Number.isInteger))).toBe(true);
    expect(shapes.some((colour) => colour.startsWith("rgba(28,28,33"))).toBe(true);
    // Nothing outside the cubes: no glow or haze.
    expect(rects.some((r) => r.width > g.cube)).toBe(false);
    expect(context.globalCompositeOperation).toBe("source-over");
    const canvas = screen.getByTestId("recorder-meter").querySelector("canvas") as HTMLCanvasElement;
    expect(canvas.style.transform).toBe("");
    expect(context.createLinearGradient).not.toHaveBeenCalled();
    // A little taller than the row's buttons, so the cubes have room to stack.
    expect(canvas).toHaveClass("h-11");
  });
});
