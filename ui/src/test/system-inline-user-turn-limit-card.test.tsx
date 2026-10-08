import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard inline user-turn rejection", () => {
  it("renders a compact amber alert with exact byte counts and recovery guidance", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "inline-user-turn-rejected",
          severity: "warn",
          data: { attemptedBytes: 30_721, limitBytes: 30_720 },
        }}
        text="Internal fallback text should not be shown"
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveAttribute("data-inline-user-turn-rejected", "true");
    expect(alert).toHaveClass("notice", "notice-warning", "notice-accent");
    expect(alert).toHaveTextContent("Message not sent");
    expect(alert).toHaveTextContent("Inline text was 30,721 bytes");
    expect(alert).toHaveTextContent("30 KiB (30,720 bytes)");
    expect(alert).toHaveTextContent("paste it into the composer again");
    expect(alert).toHaveTextContent("pasted-text attachment");
    expect(alert).not.toHaveTextContent("Internal fallback text should not be shown");
  });

  it("does not render malformed numeric metadata", () => {
    const { container } = render(
      <SystemNoticeCard
        system={{
          type: "inline-user-turn-rejected",
          severity: "warn",
          data: { attemptedBytes: "30721", limitBytes: 30_720 },
        }}
        text="Malformed"
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });
});
