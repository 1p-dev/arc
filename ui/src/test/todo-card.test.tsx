import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TodoCard } from "@/components/chat/TodoCard";

const mocks = vi.hoisted(() => ({
  gateway: { request: vi.fn() },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:main:test" }),
}));

describe("TodoCard", () => {
  beforeEach(() => {
    mocks.gateway.request.mockReset();
    mocks.gateway.request.mockResolvedValue({
      ok: true,
      payload: {
        status: "ok",
        revision: 3,
        updatedAt: 123,
        items: [{ id: "task-1", text: "Ship the feature", status: "in_progress" }],
      },
    });
  });

  it("visualises the current list without exposing user write controls", async () => {
    render(
      <TodoCard
        isRunning={false}
        result={{
          status: "ok",
          revision: 2,
          items: [{ id: "task-1", text: "Ship the feature", status: "pending" }],
        }}
      />,
    );

    expect(screen.getByText("Ship the feature")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();

    await waitFor(() => {
      expect(mocks.gateway.request).toHaveBeenCalledWith("todo.get", {
        sessionKey: "agent:main:test",
      });
      const active = screen.getByText("Active");
      expect(active).toHaveClass("bg-primary/15", "font-medium", "text-primary");
      expect(active.closest('[aria-current="step"]')).toHaveClass(
        "-mx-3",
        "border-y",
        "border-primary/20",
        "rounded-none",
        "px-4",
      );
      expect(active.closest('[aria-current="step"]')).not.toHaveClass("ring-1");
      expect(active.closest('[aria-current="step"]')?.querySelector("svg")).toHaveClass(
        "text-muted-foreground",
        "motion-safe:animate-[spin_6s_linear_infinite]",
      );
    });
  });

  it("shows a failed item with its reason", async () => {
    const failed = {
      status: "ok",
      revision: 4,
      updatedAt: 456,
      items: [
        {
          id: "task-2",
          text: "Publish the feature",
          status: "failed",
          reason: "Registry unavailable",
        },
      ],
    };
    mocks.gateway.request.mockResolvedValue({ ok: true, payload: failed });

    render(<TodoCard isRunning={false} result={failed} />);

    expect(await screen.findByText("Failed")).toHaveClass("text-destructive");
    expect(screen.getByText("Registry unavailable")).toHaveClass("text-destructive");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("does not present an unresolved list as empty", async () => {
    let resolveRequest: ((value: unknown) => void) | undefined;
    mocks.gateway.request.mockReturnValue(
      new Promise((resolve) => {
        resolveRequest = resolve;
      }),
    );

    const onConfirmedEmpty = vi.fn();
    const { container } = render(
      <TodoCard
        isRunning={false}
        result={{ status: "ok", revision: 0, updatedAt: null, items: [] }}
        onConfirmedEmpty={onConfirmedEmpty}
      />,
    );

    expect(screen.getByText("Loading")).toBeInTheDocument();
    expect(screen.queryByText("Empty")).not.toBeInTheDocument();
    expect(screen.queryByText("No tasks in this conversation.")).not.toBeInTheDocument();

    await act(async () => {
      resolveRequest?.({
        ok: true,
        payload: { status: "ok", revision: 0, updatedAt: null, items: [] },
      });
    });

    await waitFor(() => {
      expect(onConfirmedEmpty).toHaveBeenCalledOnce();
      expect(container).toBeEmptyDOMElement();
    });
  });

  it("does not let a late historical result replace a newer fetched revision", async () => {
    const current = {
      status: "ok",
      revision: 3,
      updatedAt: 123,
      items: [{ id: "task-1", text: "Ship the feature", status: "in_progress" }],
    };
    mocks.gateway.request.mockResolvedValue({ ok: true, payload: current });

    const { rerender } = render(<TodoCard isRunning={false} result={undefined} />);
    expect(await screen.findByText("Active")).toBeInTheDocument();

    rerender(
      <TodoCard
        isRunning={false}
        result={{
          status: "ok",
          revision: 2,
          updatedAt: 100,
          items: [{ id: "task-1", text: "Ship the feature", status: "pending" }],
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Active")).toBeInTheDocument();
      expect(screen.queryByText("Pending")).not.toBeInTheDocument();
    });
  });
});
