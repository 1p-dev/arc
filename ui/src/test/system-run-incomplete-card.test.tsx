import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [],
  useConnectedModels: () => ({ models: [] }),
}));

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => ({}),
  useChatModelSendRef: () => ({ current: send }),
  useChatModelSessionKeyRef: () => ({ current: null }),
}));

describe("SystemNoticeCard run incomplete", () => {
  it("renders the durable failure as a compact, non-dismissible card", () => {
    render(
      <SystemNoticeCard
        system={{ type: "run-incomplete", severity: "warn", data: { runId: "run-1" } }}
        text="The agent run failed. No detailed error was captured."
      />,
    );

    expect(screen.getByText("Response didn't finish")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Details" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
    expect(screen.queryByText(/No error detail reached the browser/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(send).toHaveBeenCalledWith("continue", "continue");
    expect(screen.getByText("Response didn't finish")).toBeInTheDocument();
  });
});
