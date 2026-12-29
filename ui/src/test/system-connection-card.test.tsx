import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const bodyOf = (toggle: HTMLElement) => document.getElementById(toggle.getAttribute("aria-controls") ?? "") as HTMLElement;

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
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("renders a failed Inbox reply notice folded behind an arrow when data.inboxKind is reply", async () => {
    const replyDetail = "Your reply was not delivered.\n\nPlease cap the hotel line at 180 per night.";
    render(
      <SystemNoticeCard
        system={{
          type: "session-input-failed",
          severity: "warn",
          data: { source: "session-input", inboxKind: "reply" },
        }}
        text={replyDetail}
      />,
    );

    const card = screen.getByRole("status");
    expect(card).not.toHaveTextContent("Automatic update skipped");
    const toggle = screen.getByRole("button", { name: "Your Inbox reply wasn't delivered" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(bodyOf(toggle)).toHaveClass("invisible");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(bodyOf(toggle)).not.toHaveClass("invisible");
    expect(bodyOf(toggle)).toHaveTextContent("Please cap the hotel line at 180 per night.");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => expect(bodyOf(toggle)).toHaveClass("invisible"));
  });

  it("renders a failed Inbox answer notice folded behind an arrow when data.inboxKind is answer", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "session-input-failed",
          severity: "warn",
          data: { source: "session-input", inboxKind: "answer" },
        }}
        text="Your answer (Approve) could not be delivered."
      />,
    );

    const card = screen.getByRole("status");
    expect(card).not.toHaveTextContent("Automatic update skipped");
    const toggle = screen.getByRole("button", { name: "Your Inbox answer wasn't delivered" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(bodyOf(toggle)).toHaveClass("invisible");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(bodyOf(toggle)).not.toHaveClass("invisible");
    expect(bodyOf(toggle)).toHaveTextContent("Your answer (Approve) could not be delivered.");
  });

  it("keeps Automatic update skipped when data.inboxKind is absent or unknown, regardless of text", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "session-input-failed",
          severity: "warn",
          data: { source: "session-input", inboxKind: "other" },
        }}
        text="Your Inbox reply or answer could not be delivered."
      />,
    );

    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("Automatic update skipped");
    expect(card).not.toHaveTextContent("Your Inbox reply wasn't delivered");
    expect(card).not.toHaveTextContent("Your Inbox answer wasn't delivered");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("renders stopped-partway headings instead of Automatic update skipped for Inbox and general turns", () => {
    const { rerender } = render(
      <SystemNoticeCard
        system={{
          type: "session-input-failed",
          severity: "warn",
          data: { source: "session-input", inboxKind: "reply", stoppedPartway: "tool" },
        }}
        text="Your Inbox reply started a turn, but it stopped partway after running a tool."
      />,
    );
    let card = screen.getByRole("status");
    expect(card).toHaveTextContent("Your Inbox reply stopped partway");
    expect(card).not.toHaveTextContent("Automatic update skipped");
    expect(screen.queryByRole("button")).toBeNull();

    rerender(
      <SystemNoticeCard
        system={{
          type: "session-input-failed",
          severity: "warn",
          data: { source: "session-input", inboxKind: "answer", stoppedPartway: "answer" },
        }}
        text="Your Inbox answer started a turn, but it stopped partway after part of an answer was written."
      />,
    );
    card = screen.getByRole("status");
    expect(card).toHaveTextContent("Your Inbox answer stopped partway");
    expect(card).not.toHaveTextContent("Automatic update skipped");

    rerender(
      <SystemNoticeCard
        system={{
          type: "session-input-failed",
          severity: "warn",
          data: { source: "session-input", stoppedPartway: "tool" },
        }}
        text="A scheduled timer's turn stopped partway after running a tool."
      />,
    );
    card = screen.getByRole("status");
    expect(card).toHaveTextContent("Turn stopped partway");
    expect(card).not.toHaveTextContent("Automatic update skipped");
  });
});
