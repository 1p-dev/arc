import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard timer callback", () => {
  it("shows only the consumer UI message", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "timer-callback",
          severity: "info",
          data: { uiMessage: "Checking whether the server started" },
        }}
        text="Internal callback instructions"
      />,
    );

    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("Checking whether the server started");
    expect(card).not.toHaveTextContent("Internal callback instructions");
  });
});
