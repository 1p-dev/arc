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
    // The blue accent stays: the info tone's bar and icon on the notice surface (ruling 65)
    expect(speakBackCard).toHaveClass("notice", "notice-thread", "notice-info", "notice-accent");
    expect(speakBackCard.querySelector("svg")).toHaveClass("lucide-volume2");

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
    // Told apart from Speak back by its icon and its words; the same tone and bar
    expect(liveVoiceCard).toHaveClass("notice", "notice-info", "notice-accent");
    expect(liveVoiceCard.querySelector("svg")).toHaveClass("lucide-audio-lines");
    expect(liveVoiceCard.querySelector("svg")).not.toHaveClass("lucide-volume2");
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

  it("renders a model-fit refusal as an in-thread warning notice", () => {
    const text =
      "Can't switch to `openai/gpt-small`: this thread is ~180k tokens; that model's window is 128k.";
    render(
      <SystemNoticeCard
        system={{
          type: "model-refused",
          severity: "warn",
          data: {
            candidate: "openai/gpt-small",
            required: 180_000,
            candidateContextWindow: 128_000,
          },
        }}
        text={text}
      />,
    );

    const notice = screen.getByText(text).closest("[data-notice]");
    expect(notice).toHaveClass("notice-warning", "notice-accent");
    expect(notice?.querySelector("svg")).not.toBeNull();
    expect(notice?.querySelector("button")).toBeNull();
  });
});
