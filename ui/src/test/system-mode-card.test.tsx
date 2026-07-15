import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard conversation modes", () => {
  it("renders Speak back and live voice changes through the same mode widget", () => {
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

    expect(screen.getByRole("status")).toHaveAttribute("data-conversation-mode", "speak-back");
    expect(screen.getByRole("status")).toHaveAttribute("data-enabled", "true");

    rerender(
      <SystemNoticeCard
        system={{
          type: "mode-change",
          severity: "info",
          data: { source: "conversation-mode", mode: "live-voice", enabled: false },
        }}
        text="Voice call ended: replies are written text again."
      />,
    );

    expect(screen.getByRole("status")).toHaveAttribute("data-conversation-mode", "live-voice");
    expect(screen.getByRole("status")).toHaveAttribute("data-enabled", "false");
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
