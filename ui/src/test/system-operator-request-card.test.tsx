import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard operator request", () => {
  it("shows the runtime's short line, never the model's instruction", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "operator-request",
          severity: "info",
          data: { source: "operator-request", event: "answered", requestId: "op_1", uiMessage: "The operator answered on telegram" },
        }}
        text="The operator answered your question (operator request op_1) on telegram. Carry on with the work."
      />,
    );

    const card = screen.getByRole("status");
    expect(card).toHaveTextContent("The operator answered on telegram");
    expect(card).not.toHaveTextContent("Carry on with the work");
  });

  it("still says something when the line is missing", () => {
    render(
      <SystemNoticeCard
        system={{ type: "operator-request", severity: "info", data: { event: "routed" } }}
        text="Do not redo that work in this conversation."
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("Operator request");
  });
});
