import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AudioRecorder } from "@/components/chat/AudioRecorder";
import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import {
  SPEAK_BACK_SPINNER_DELAY_MS,
  SpeakBackButton,
} from "@/components/chat/SpeakBackButton";
import type { AudioRecorderControls } from "@/hooks/useAudioRecorder";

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
    expect(screen.getByTestId("recorder-elapsed")).toHaveClass("mr-2", "opacity-100");

    fireEvent.click(screen.getByRole("button", { name: "Pause recording" }));
    expect(recorderControls.pause).toHaveBeenCalledOnce();

    fireEvent.click(options);
    // The options panel is modal: opening it over a live recording pauses the
    // recorder too (the phase here is pinned to "recording", so it counts).
    expect(recorderControls.pause).toHaveBeenCalledTimes(2);
    const speakBack = screen.getByRole("checkbox", { name: "Speak back" });
    const continueListening = screen.getByRole("checkbox", { name: "Continue listening" });
    const auto = screen.getByRole("checkbox", { name: "Auto send" });
    expect(speakBack).toBeChecked();
    expect(continueListening).toBeChecked();
    expect(auto).not.toBeChecked();
    expect(auto).toHaveClass("border-input");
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
      expect(screen.getAllByText("Choose how voice messages and spoken replies behave.").length)
        .toBeGreaterThan(0);
    });
    fireEvent.click(options);
    expect(screen.getByText("Choose how voice messages and replies behave.")).toBeInTheDocument();
    expect(screen.getByText("Have the agent read replies aloud.")).toBeInTheDocument();
    expect(screen.getByText("Listen again after every agent reply.")).toBeInTheDocument();
    expect(screen.getByText("Send the recording after you pause.")).toBeInTheDocument();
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
      expect(screen.getByText("Applies straight away, even mid-recording.")).toBeInTheDocument();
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

  it("keeps a compact destructive cancel action available while the microphone warms up", async () => {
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
    const cancel = screen.getByRole("button", { name: "Cancel recording", hidden: true });
    expect(within(cancel).getByTestId("cancel-recording-icon")).toBeInTheDocument();

    fireEvent.focus(cancel);
    await waitFor(() => {
      expect(screen.getAllByText(/stop this recording and delete the audio captured so far/i).length)
        .toBeGreaterThan(0);
    });

    fireEvent.click(cancel);
    expect(recorderControls.cancel).toHaveBeenCalledOnce();
    await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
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
    expect(screen.queryByTestId("recorder-elapsed")).not.toBeInTheDocument();
    expect(screen.getByTestId("audio-recorder-row").querySelector("canvas")).toBeNull();
    expect(screen.getByRole("button", { name: "Send recording" })).toBeEnabled();
    expect(screen.getByRole("status")).toHaveTextContent("Paused · Saved on this device");

    fireEvent.click(resume);
    expect(recorderControls.resume).toHaveBeenCalledOnce();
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
