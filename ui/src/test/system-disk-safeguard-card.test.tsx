import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard disk safeguard", () => {
  it("renders a static status notice with recovery guidance", () => {
    const { container } = render(
      <SystemNoticeCard
        system={{ type: "disk-safeguard", severity: "warn" }}
        text="This agent is stopped by the low-disk safeguard."
      />,
    );

    const notice = screen.getByRole("status");
    expect(
      within(notice).getByText("Work stopped: disk space critically low"),
    ).toBeInTheDocument();
    expect(
      within(notice).getByText(
        "Agent-owned work has stopped to protect the remaining disk space. Use one main agent to coordinate recovery; main chats remain available for that purpose. Other sessions can continue after the safeguard clears.",
      ),
    ).toBeInTheDocument();

    const icon = notice.querySelector("svg");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(within(notice).queryByRole("button")).not.toBeInTheDocument();
    expect(container.querySelector('[class*="animate-"]')).not.toBeInTheDocument();
  });
});
