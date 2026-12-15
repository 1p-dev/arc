import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard timer callback", () => {
  it("shows only the consumer UI message for a timer set by the person", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "timer-callback",
          severity: "info",
          data: { uiMessage: "Checking whether the server started", setBy: "person" },
        }}
        text="Internal callback instructions"
      />,
    );

    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("Checking whether the server started");
    expect(card).not.toHaveTextContent("Internal callback instructions");
  });

  it("draws nothing for a timer set by the agent itself", () => {
    const { container } = render(
      <SystemNoticeCard
        system={{
          type: "timer-callback",
          severity: "info",
          data: { uiMessage: "Coder check: repo search and seats", setBy: "agent" },
        }}
        text="Internal callback instructions"
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("reads a missing setBy defensively as agent and draws nothing", () => {
    const { container } = render(
      <SystemNoticeCard
        system={{
          type: "timer-callback",
          severity: "info",
          data: { uiMessage: "Coder check: repo search and seats" },
        }}
        text="Internal callback instructions"
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });
});
