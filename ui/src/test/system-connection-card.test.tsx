import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard connection delivery", () => {
  it("renders a connected adapter as a typed status card", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "connection-status",
          severity: "info",
          data: { provider: "Google Workspace", status: "connected" },
        }}
        text="Google Workspace connected"
      />,
    );

    const card = screen.getByRole("status");
    expect(card).toHaveAttribute("data-connection-status", "connected");
    expect(card).toHaveTextContent("Google Workspace connected");
  });

  it("renders a watchdog restart as a failure-styled card that says what happened (#468)", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "connection-status",
          severity: "error",
          data: {
            source: "gateway-watchdog",
            provider: "Gateway",
            status: "restarted",
          },
        }}
        text="The gateway restarted itself: its event loop was blocked for more than 2 minutes."
      />,
    );

    const card = screen.getByRole("status");
    expect(card).toHaveAttribute("data-connection-status", "restarted");
    expect(card).toHaveTextContent("Gateway restarted itself");
    expect(card).not.toHaveTextContent("connection failed");
    expect(card).toHaveTextContent("blocked for more than 2 minutes");
  });

  it("renders a dropped automatic input as a visible bounded-failure notice", () => {
    render(
      <SystemNoticeCard
        system={{ type: "session-input-failed", severity: "warn" }}
        text="An automatic update could not be processed and was skipped so later updates can continue."
      />,
    );

    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("Automatic update skipped");
    expect(card).toHaveTextContent("later updates can continue");
  });
});
