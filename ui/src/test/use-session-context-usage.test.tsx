/** @vitest-environment jsdom */

import { useEffect, type ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const listeners = new Set<(event: { type: string; entityId?: string }) => void>();

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (cb: (event: { type: string; entityId?: string }) => void) => {
    useEffect(() => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    }, [cb]);
  },
}));

import { GatewayContext } from "@/gateway/store";
import { useSessionContextUsage, type SessionContextUsageResult } from "@/monitors/hooks";

class MockGatewayClient {
  status = "connected";
  error: string | null = null;
  request = vi.fn();

  onStatus() {
    return () => undefined;
  }
}

function wrapperFor(gateway: MockGatewayClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
  };
}

function usagePayload(sessionKey: string, effective: number): SessionContextUsageResult {
  return {
    sessionKey,
    model: "claude-opus-5-5",
    modelProvider: "anthropic",
    modelOverride: null,
    providerOverride: null,
    contextWindow: 1_000_000,
    lastTurnPromptTokens: effective,
    inputTokens: effective,
    effective,
    pct: effective > 0 ? Math.round((effective / 1_000_000) * 1000) / 10 : null,
    bucket: effective > 0 ? "ok" : "unknown",
    source: effective > 0 ? "last-turn" : "none",
  };
}

beforeEach(() => {
  listeners.clear();
  vi.clearAllMocks();
});

describe("useSessionContextUsage", () => {
  it("skips session_index.context_usage until enabled becomes true, then fetches and tracks updates", async () => {
    const gateway = new MockGatewayClient();
    const key = "agent:main:aa:accounts-side-chat";
    gateway.request
      .mockResolvedValueOnce({ ok: true, payload: usagePayload(key, 12_000) })
      .mockResolvedValueOnce({ ok: true, payload: usagePayload(key, 24_000) });

    const { result, rerender } = renderHook(
      ({ sessionKey, enabled }: { sessionKey: string; enabled: boolean }) =>
        useSessionContextUsage(sessionKey, { enabled }),
      {
        initialProps: { sessionKey: key, enabled: false },
        wrapper: wrapperFor(gateway),
      },
    );

    expect(result.current).toBeNull();
    expect(gateway.request).not.toHaveBeenCalled();

    // Even if an event fires while still disabled, stay quiet until the row exists.
    act(() => {
      for (const listener of listeners) {
        listener({ type: "session_index.updated", entityId: key });
      }
    });
    expect(gateway.request).not.toHaveBeenCalled();

    // Once the first message saves the row, enabled flips true and usage loads.
    rerender({ sessionKey: key, enabled: true });
    await waitFor(() => expect(result.current?.effective).toBe(12_000));
    expect(gateway.request).toHaveBeenCalledTimes(1);
    expect(gateway.request).toHaveBeenCalledWith("session_index.context_usage", { sessionKey: key });

    // Unrelated session update is ignored; matching session update refetches.
    act(() => {
      for (const listener of listeners) {
        listener({ type: "session_index.updated", entityId: "agent:main:aa:other" });
      }
    });
    expect(gateway.request).toHaveBeenCalledTimes(1);

    act(() => {
      for (const listener of listeners) {
        listener({ type: "session_index.updated", entityId: key });
      }
    });
    await waitFor(() => expect(result.current?.effective).toBe(24_000));
    expect(gateway.request).toHaveBeenCalledTimes(2);
  });

  it("ignores a late response from a previous session after switching", async () => {
    const gateway = new MockGatewayClient();
    let resolveFirst!: (res: { ok: boolean; payload: SessionContextUsageResult }) => void;
    const firstPromise = new Promise<{ ok: boolean; payload: SessionContextUsageResult }>((resolve) => {
      resolveFirst = resolve;
    });
    gateway.request
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce({ ok: true, payload: usagePayload("agent:main:aa:second", 5_000) });

    const { result, rerender } = renderHook(
      ({ sessionKey, enabled }: { sessionKey: string; enabled: boolean }) =>
        useSessionContextUsage(sessionKey, { enabled }),
      {
        initialProps: { sessionKey: "agent:main:aa:first", enabled: true },
        wrapper: wrapperFor(gateway),
      },
    );

    rerender({ sessionKey: "agent:main:aa:second", enabled: true });
    await waitFor(() => expect(result.current?.sessionKey).toBe("agent:main:aa:second"));

    await act(async () => {
      resolveFirst({ ok: true, payload: usagePayload("agent:main:aa:first", 99_000) });
      await Promise.resolve();
    });

    expect(result.current?.sessionKey).toBe("agent:main:aa:second");
    expect(result.current?.effective).toBe(5_000);
  });
});
