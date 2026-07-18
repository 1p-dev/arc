/** @vitest-environment jsdom */

import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    onStatus: vi.fn(() => () => undefined),
  },
  getChatTrashCount: vi.fn(),
  orchestrationHandler: null as null | ((event: {
    type: string;
    payload?: { action?: string };
  }) => void),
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
  state.orchestrationHandler = null;
  state.getChatTrashCount.mockResolvedValue(4);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useChatTrashCount", () => {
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
