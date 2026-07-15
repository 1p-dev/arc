import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard conversation modes", () => {
  it("gives enabled Speak back and live voice modes distinct accents", () => {
    const { rerender } = render(
      <SystemNoticeCard
        system={{
          type: "mode-change",
          severity: "info",
          data: { source: "conversation-mode", mode: "speak-back", enabled: true },
        }}
        text="Speak back is on: replies in this chat will include audio."
      />,
    );

    const speakBackCard = screen.getByRole("status");
    expect(speakBackCard).toHaveAttribute("data-conversation-mode", "speak-back");
    expect(speakBackCard).toHaveAttribute("data-enabled", "true");
    expect(speakBackCard).toHaveClass("border-l-[hsl(var(--status-active))]");
    expect(speakBackCard.querySelector("svg")).toHaveClass("text-[hsl(var(--status-active))]");

    rerender(
      <SystemNoticeCard
        system={{
          type: "mode-change",
          severity: "info",
          data: { source: "conversation-mode", mode: "live-voice", enabled: true },
        }}
        text="Voice call started."
      />,
    );

    const liveVoiceCard = screen.getByRole("status");
    expect(liveVoiceCard).toHaveAttribute("data-conversation-mode", "live-voice");
    expect(liveVoiceCard).toHaveAttribute("data-enabled", "true");
    expect(liveVoiceCard).toHaveClass("border-l-brand-icon");
    expect(liveVoiceCard).not.toHaveClass("border-l-[hsl(var(--status-active))]");
    expect(liveVoiceCard.querySelector("svg")).toHaveClass("text-brand-icon");
  });

  it("hides the legacy duplicate voice-interruption notice", () => {
    const { container } = render(
      <SystemNoticeCard
        system={{
          type: "system-notice",
          severity: "info",
          data: { source: "voice", event: "interrupted" },
        }}
        text={'Caller interrupted the assistant while it was saying: "Hello"'}
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });
});
