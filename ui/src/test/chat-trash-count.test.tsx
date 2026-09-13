/** @vitest-environment jsdom */

import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    onStatus: vi.fn(() => () => undefined),
  },
  getChatTrashCount: vi.fn(),
  project: {
    ready: true,
    scopeProjectId: undefined as string | undefined,
  },
  orchestrationHandler: null as null | ((event: {
    type: string;
    payload?: { action?: string };
  }) => void),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => state.project,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
}));

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: typeof state.orchestrationHandler) => {
    state.orchestrationHandler = handler;
  },
}));

vi.mock("@/lib/chat-trash", () => ({
  getChatTrashCount: (...args: unknown[]) => state.getChatTrashCount(...args),
  isChatTrashLifecycleAction: (action: unknown) => action === "trash" || action === "purge" || action === "restore",
}));

import { useChatTrashCount } from "@/hooks/useChatTrashCount";

function CountHarness() {
  return <output data-testid="trash-count">{useChatTrashCount()}</output>;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  state.gateway.status = "connected";
  state.project.ready = true;
  state.project.scopeProjectId = undefined;
  state.orchestrationHandler = null;
  state.getChatTrashCount.mockResolvedValue(4);
});

afterEach(() => {
  vi.useRealTimers();
});

async function settle() {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("useChatTrashCount", () => {
  it("counts the scoped project, or the whole instance under All projects", async () => {
    state.project.scopeProjectId = "project-a";
    state.getChatTrashCount.mockImplementation(async (_gateway, options: { projectId?: string }) => (
      options.projectId === "project-a" ? 3 : 12
    ));
    const view = render(<CountHarness />);

    await settle();
    expect(screen.getByTestId("trash-count")).toHaveTextContent("3");
    expect(state.getChatTrashCount).toHaveBeenCalledTimes(1);
    expect(state.getChatTrashCount).toHaveBeenCalledWith(state.gateway, { projectId: "project-a" });

    // All projects in the header: the badge becomes the instance total, and
    // the scope change alone triggers the one fresh request.
    state.project.scopeProjectId = undefined;
    view.rerender(<CountHarness />);
    await settle();
    expect(state.getChatTrashCount).toHaveBeenCalledTimes(2);
    expect(state.getChatTrashCount).toHaveBeenLastCalledWith(state.gateway, {});
    expect(screen.getByTestId("trash-count")).toHaveTextContent("12");
  });

  it("does not request while the scope is unresolved, and drops a stale scope's answer", async () => {
    state.project.ready = false;
    const view = render(<CountHarness />);
    await settle();
    expect(state.getChatTrashCount).not.toHaveBeenCalled();
    expect(screen.getByTestId("trash-count")).toHaveTextContent("0");

    let finishGlobal: ((value: number) => void) | undefined;
    state.getChatTrashCount.mockImplementation((_gateway, options: { projectId?: string }) => (
      options.projectId
        ? Promise.resolve(2)
        : new Promise<number>((resolve) => { finishGlobal = resolve; })
    ));
    state.project.ready = true;
    view.rerender(<CountHarness />);
    await settle();
    expect(state.getChatTrashCount).toHaveBeenCalledTimes(1);

    state.project.scopeProjectId = "project-b";
    view.rerender(<CountHarness />);
    await settle();
    expect(screen.getByTestId("trash-count")).toHaveTextContent("2");

    // The instance-wide answer from before the scope change lands late. It
    // belongs to a scope that is no longer shown and must not paint.
    await act(async () => {
      finishGlobal?.(40);
      await Promise.resolve();
    });
    expect(screen.getByTestId("trash-count")).toHaveTextContent("2");
  });

  it("settles a burst of lifecycle events before requesting one fresh count", async () => {
    render(<CountHarness />);

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("trash-count")).toHaveTextContent("4");
    expect(state.getChatTrashCount).toHaveBeenCalledTimes(1);

    state.getChatTrashCount.mockResolvedValue(2);
    act(() => {
      for (let index = 0; index < 5; index += 1) {
        state.orchestrationHandler?.({
          type: "session_index.updated",
          payload: { action: "purge" },
        });
      }
    });

    await act(async () => {
      vi.advanceTimersByTime(749);
      await Promise.resolve();
    });
    expect(state.getChatTrashCount).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(state.getChatTrashCount).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("trash-count")).toHaveTextContent("2");
  });
});
