import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AudioRecorder } from "@/components/chat/AudioRecorder";
import type { AudioRecorderControls } from "@/hooks/useAudioRecorder";

function controls(): AudioRecorderControls {
  return {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => null),
    cancel: vi.fn(),
    setSending: vi.fn(),
    setIdle: vi.fn(),
  };
}

describe("AudioRecorder mode controls", () => {
  it("exposes Speak back and Auto as pressed-state buttons beside Send", () => {
    const onSpeakBackChange = vi.fn();
    const onAutoSubmitChange = vi.fn();
    const onSend = vi.fn();

    render(
      <AudioRecorder
        state={{ phase: "recording", elapsed: 4, waveform: null, streaming: false }}
        controls={controls()}
        onSend={onSend}
        onCancel={vi.fn()}
        speakBackEnabled
        speakBackPending={false}
        onSpeakBackChange={onSpeakBackChange}
        autoSubmitEnabled={false}
        onAutoSubmitChange={onAutoSubmitChange}
      />,
    );

    const speakBack = screen.getByRole("button", { name: "Speak back" });
    const auto = screen.getByRole("button", { name: "Auto send" });
    const send = screen.getByRole("button", { name: "Send recording" });
    expect(speakBack).toHaveAttribute("aria-pressed", "true");
    expect(auto).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(speakBack);
    fireEvent.click(auto);
    fireEvent.click(send);
    expect(onSpeakBackChange).toHaveBeenCalledWith(false);
    expect(onAutoSubmitChange).toHaveBeenCalledWith(true);
    expect(onSend).toHaveBeenCalledOnce();
  });

  it("exposes explanations for both mode buttons", async () => {
    render(
      <AudioRecorder
        state={{ phase: "recording", elapsed: 1, waveform: null, streaming: false }}
        controls={controls()}
        onSend={vi.fn()}
        onCancel={vi.fn()}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        autoSubmitEnabled={false}
        onAutoSubmitChange={vi.fn()}
      />,
    );

    fireEvent.focus(screen.getByRole("button", { name: "Speak back" }));
    await waitFor(() => {
      expect(screen.getAllByText(/include a spoken version/i).length).toBeGreaterThan(0);
    });

    fireEvent.blur(screen.getByRole("button", { name: "Speak back" }));
    fireEvent.focus(screen.getByRole("button", { name: "Auto send" }));
    await waitFor(() => {
      expect(screen.getAllByText(/after you stop speaking/i).length).toBeGreaterThan(0);
    });
  });
});
