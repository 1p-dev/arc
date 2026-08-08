import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard audio transcript hand-off", () => {
  it("renders structured transcript metadata without exposing model instructions", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "audio-transcript-ready",
          severity: "info",
          data: {
            source: "audio-transcript",
            path: "attachments/transcripts/audio-transcript-example.txt",
            bytes: 142_271,
            audioCount: 1,
          },
        }}
        text="Internal instruction to call summarise_file"
      />,
    );

    const card = screen.getByRole("status");
    expect(card).toHaveAttribute("data-audio-transcript-ready", "true");
    expect(card).toHaveTextContent("Audio transcript ready");
    expect(card).toHaveTextContent("139 KiB saved for the agent");
    expect(card).toHaveTextContent("attachments/transcripts/audio-transcript-example.txt");
    expect(card).not.toHaveTextContent("Internal instruction");
    expect(card).not.toHaveTextContent("summarise_file");
  });

  it("hides malformed metadata instead of falling back to raw text", () => {
    const { container } = render(
      <SystemNoticeCard
        system={{
          type: "audio-transcript-ready",
          severity: "info",
          data: { path: "attachments/transcripts/example.txt", bytes: "142271" },
        }}
        text="Internal fallback"
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });
});
