import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true })),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard exec approval", () => {
  it("shows a one-click approval without exposing orchestration identifiers", async () => {
    render(
      <SystemNoticeCard
        system={{
          type: "exec-approval",
          severity: "warn",
          data: {
            source: "exec-approval",
            event: "requested",
            approvalId: "hidden-approval-id",
            command: "echo ready",
            expiresAtMs: Date.now() + 60_000,
          },
        }}
        text="Internal approval instructions"
      />,
    );

    expect(screen.getByText("Command needs approval")).toBeInTheDocument();
    expect(screen.getByText("echo ready")).toBeInTheDocument();
    expect(screen.queryByText("hidden-approval-id")).not.toBeInTheDocument();
    expect(screen.queryByText("Internal approval instructions")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith("exec.approval.resolve", {
        id: "hidden-approval-id",
        decision: "allow-once",
      });
    });
    expect(screen.getByText("Command approved")).toBeInTheDocument();
  });

  it("renders a completed command as a compact status", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "exec-approval",
          severity: "info",
          data: {
            source: "exec-approval",
            event: "completed",
            approvalId: "hidden-approval-id",
            command: "echo ready",
            exitCode: 0,
          },
        }}
        text="Model-only completion detail"
      />,
    );

    expect(screen.getByText("Command finished")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Run" })).not.toBeInTheDocument();
    expect(screen.queryByText("Model-only completion detail")).not.toBeInTheDocument();
  });
});
