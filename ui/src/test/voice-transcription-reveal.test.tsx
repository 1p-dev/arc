/** @vitest-environment jsdom */

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { VoiceTranscriptionReveal } from "@/components/assistant-ui/thread/VoiceTranscriptionReveal";

describe("VoiceTranscriptionReveal", () => {
  it("expands a transcript that replaces the mounted pending state", () => {
    const { container, rerender } = render(
      <VoiceTranscriptionReveal pending>
        <span>Transcript</span>
      </VoiceTranscriptionReveal>,
    );
    const reveal = container.querySelector<HTMLElement>("[data-voice-transcription-reveal]");

    expect(reveal).toHaveClass("grid-rows-[0fr]", "opacity-0");
    expect(reveal).toHaveAttribute("aria-hidden", "true");

    rerender(
      <VoiceTranscriptionReveal pending={false}>
        <span>Transcript</span>
      </VoiceTranscriptionReveal>,
    );

    expect(reveal).toHaveClass("grid-rows-[1fr]", "opacity-100");
    expect(reveal).not.toHaveAttribute("aria-hidden");

    rerender(
      <VoiceTranscriptionReveal pending={false}>
        <span>Corrected transcript</span>
      </VoiceTranscriptionReveal>,
    );

    expect(container.querySelector("[data-voice-transcription-reveal]")).toBe(reveal);
  });

  it("does not wrap or animate an ordinary message", () => {
    const { container, getByText } = render(
      <VoiceTranscriptionReveal pending={false}>
        <span>Ordinary message</span>
      </VoiceTranscriptionReveal>,
    );

    expect(getByText("Ordinary message")).toBeInTheDocument();
    expect(container.querySelector("[data-voice-transcription-reveal]")).toBeNull();
  });
});
