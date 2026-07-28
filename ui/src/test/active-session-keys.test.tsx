/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { GatewayContext } from "@/gateway/store";
import { useActiveSessionKeys } from "@/hooks/useActiveSessionKeys";

class MockGatewayClient {
  status = "connected";
  error = null;
  snapshot = null;
  serverInfo = null;
  features = { methods: ["sessions.active"], events: ["agent", "chat", "sessions.changed"] };
  activeKeys = ["agent:main:aa:running"];
  private eventHandlers = new Map<string, Set<(payload: unknown) => void>>();

  request = vi.fn(async () => ({
    ok: true,
    payload: {
      runs: this.activeKeys.map((sessionKey) => ({ sessionKey })),
    },
  }));

  on(event: string, handler: (payload: unknown) => void) {
    const handlers = this.eventHandlers.get(event) ?? new Set();
    handlers.add(handler);
    this.eventHandlers.set(event, handlers);
    return () => handlers.delete(handler);
  }

  onStatus() {
    return () => undefined;
  }

  emit(event: string, payload: unknown) {
    for (const handler of this.eventHandlers.get(event) ?? []) handler(payload);
  }
}

function wrapperFor(gateway: MockGatewayClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
  };
}

describe("useActiveSessionKeys", () => {
  it("loads only while enabled and refreshes after lifecycle changes", async () => {
    const gateway = new MockGatewayClient();
    const { result, rerender, unmount } = renderHook(
      ({ enabled }) => useActiveSessionKeys(enabled),
      { initialProps: { enabled: false }, wrapper: wrapperFor(gateway) },
    );

    expect(gateway.request).not.toHaveBeenCalled();

    rerender({ enabled: true });
    await waitFor(() => {
      expect(result.current.activeSessionKeys.has("agent:main:aa:running")).toBe(true);
    });

    gateway.activeKeys = [];
    act(() => {
      gateway.emit("agent", { stream: "lifecycle", data: { phase: "end" } });
    });
    await waitFor(() => {
      expect(result.current.activeSessionKeys.size).toBe(0);
    });

    unmount();
  });
});
