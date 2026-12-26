/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: () => undefined,
}));

import { GatewayContext } from "@/gateway/store";
import {
  clearSessionIndexReadCache,
  loadSessionIndexEntry,
  noteChatStarted,
  useSessionIndexEntry,
  useSessionIndexRead,
} from "@/gateway/sessionIndexReadCache";

class MockGatewayClient {
  status = "connected";
  error: string | null = null;
  request = vi.fn();

  onStatus() {
    return () => undefined;
  }
}

function row(sessionKey: string, title = "Shared row") {
  return {
    sessionKey,
    sessionId: sessionKey,
    agentId: "main",
    title,
    isPinned: false,
    pinLabel: null,
    kind: "direct",
    model: "openai/gpt-5",
    messageCount: 3,
    durationMs: null,
    firstText: null,
    lastText: null,
    firstTextAt: null,
    lastTextAt: null,
    inputTokens: 120,
    outputTokens: 40,
    totalTokens: 160,
    createdAt: "2026-07-29T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z",
    deletedAt: null,
  };
}

function wrapperFor(gateway: MockGatewayClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("session index read cache", () => {
  it("shares concurrent reads for one key while keeping different keys separate", async () => {
    const gateway = new MockGatewayClient();
    gateway.request.mockImplementation(async (
      method: string,
      params: { sessionKey: string },
    ) => {
      expect(method).toBe("session_index.get");
      return {
        ok: true,
        payload: { session: row(params.sessionKey) },
      };
    });

    const key = "agent:main:chat-a";
    const results = await Promise.all([
      loadSessionIndexEntry(gateway as never, key),
      loadSessionIndexEntry(gateway as never, key),
      loadSessionIndexEntry(gateway as never, key),
      loadSessionIndexEntry(gateway as never, key),
    ]);

    expect(results.map((entry) => entry?.sessionKey)).toEqual([
      key,
      key,
      key,
      key,
    ]);
    expect(gateway.request).toHaveBeenCalledTimes(1);

    await loadSessionIndexEntry(gateway as never, "agent:main:chat-b");
    expect(gateway.request).toHaveBeenCalledTimes(2);
  });

  it("shares a forced refresh and retries after a rejected read", async () => {
    const gateway = new MockGatewayClient();
    const key = "agent:main:chat-a";
    gateway.request.mockResolvedValueOnce({
      ok: true,
      payload: { session: row(key, "Initial") },
    });
    await loadSessionIndexEntry(gateway as never, key);

    gateway.request.mockResolvedValue({
      ok: true,
      payload: { session: row(key, "Refreshed") },
    });
    const refreshed = await Promise.all([
      loadSessionIndexEntry(gateway as never, key, { force: true }),
      loadSessionIndexEntry(gateway as never, key, { force: true }),
    ]);
    expect(refreshed.map((entry) => entry?.title)).toEqual(["Refreshed", "Refreshed"]);
    expect(gateway.request).toHaveBeenCalledTimes(2);

    const retryGateway = new MockGatewayClient();
    retryGateway.request
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValueOnce({
        ok: true,
        payload: { session: row(key, "Recovered") },
      });
    await expect(
      loadSessionIndexEntry(retryGateway as never, key),
    ).rejects.toThrow("temporary failure");
    await expect(
      loadSessionIndexEntry(retryGateway as never, key),
    ).resolves.toMatchObject({ title: "Recovered" });
    expect(retryGateway.request).toHaveBeenCalledTimes(2);
  });

  it("gives simultaneous hook consumers the same point read", async () => {
    const gateway = new MockGatewayClient();
    const key = "agent:main:chat-a";
    clearSessionIndexReadCache(gateway as never);
    gateway.request.mockResolvedValue({
      ok: true,
      payload: { session: row(key) },
    });

    const header = renderHook(() => useSessionIndexEntry(key), {
      wrapper: wrapperFor(gateway),
    });
    const composer = renderHook(() => useSessionIndexEntry(key), {
      wrapper: wrapperFor(gateway),
    });

    await waitFor(() => {
      expect(header.result.current?.title).toBe("Shared row");
      expect(composer.result.current?.title).toBe("Shared row");
    });
    expect(gateway.request).toHaveBeenCalledTimes(1);
  });

  it("never calls session_index.get for synthetic inbox-entry scope keys or malformed keys", async () => {
    const gateway = new MockGatewayClient();
    clearSessionIndexReadCache(gateway as never);
    gateway.request.mockResolvedValue({
      ok: true,
      payload: { session: null },
    });

    for (const nonSessionKey of ["inbox-entry:", "inbox-entry:op_123", "", "   ", "agent:main:", ":main"]) {
      const loaded = await loadSessionIndexEntry(gateway as never, nonSessionKey);
      expect(loaded, nonSessionKey).toBeNull();
    }

    const emptyScope = renderHook(() => useSessionIndexEntry("inbox-entry:"), {
      wrapper: wrapperFor(gateway),
    });
    const entryScope = renderHook(() => useSessionIndexEntry("inbox-entry:op_123"), {
      wrapper: wrapperFor(gateway),
    });

    await Promise.resolve();
    expect(emptyScope.result.current).toBeNull();
    expect(entryScope.result.current).toBeNull();
    expect(gateway.request).not.toHaveBeenCalled();
  });
});

describe("how far a row has been read", () => {
  it("tells no row from not read yet, and a failed read from both", async () => {
    const gateway = new MockGatewayClient();
    const key = "agent:main:aa:read-state";
    gateway.request.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, payload: { session: null } });
    const { result } = renderHook(() => useSessionIndexRead(key), { wrapper: wrapperFor(gateway) });
    expect(result.current).toMatchObject({ answered: 0, failed: false });
    await act(async () => void (await loadSessionIndexEntry(gateway as never, key)));
    expect(result.current).toMatchObject({ answered: 0, failed: true });
    await act(async () => void (await loadSessionIndexEntry(gateway as never, key)));
    expect(result.current).toMatchObject({ answered: 2, failed: false });
  });

  it("keeps which request failed when it is tried again", async () => {
    const gateway = new MockGatewayClient();
    const key = "agent:main:aa:read-retry";
    gateway.request.mockResolvedValueOnce({ ok: false }).mockImplementationOnce(() => new Promise(() => {}));
    const { result } = renderHook(() => useSessionIndexRead(key), { wrapper: wrapperFor(gateway) });
    await act(async () => void (await loadSessionIndexEntry(gateway as never, key)));
    expect(result.current).toMatchObject({ failed: true, failedRequest: 1 });
    act(() => result.current.readAgain());
    expect(result.current).toMatchObject({ answered: 0, failed: false, failedRequest: 1 });
  });

  it("reads again with a request of its own when one is already on its way", async () => {
    const gateway = new MockGatewayClient();
    const key = "agent:main:aa:read-again";
    let answer: (value: unknown) => void = () => {};
    gateway.request
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      .mockResolvedValueOnce({ ok: true, payload: { session: row(key) } });
    const { result } = renderHook(() => useSessionIndexRead(key), { wrapper: wrapperFor(gateway) });
    void loadSessionIndexEntry(gateway as never, key);
    act(() => result.current.readAgain());
    expect(gateway.request).toHaveBeenCalledTimes(1);
    await act(async () => answer({ ok: true, payload: { session: null } }));
    await waitFor(() => expect(result.current.answered).toBe(2));
    expect(gateway.request).toHaveBeenCalledTimes(2);
  });

  it("reads the row again at a chat's start, and still knows of the start when the message box comes back", async () => {
    const gateway = new MockGatewayClient();
    const key = "agent:main:aa:started-here";
    gateway.request.mockResolvedValue({ ok: true, payload: { session: null } });
    const first = renderHook(() => useSessionIndexRead(key), { wrapper: wrapperFor(gateway) });
    await act(async () => void (await loadSessionIndexEntry(gateway as never, key)));
    expect(first.result.current).toMatchObject({ answered: 1, start: null });

    await act(async () => noteChatStarted(gateway as never, key, "claude"));
    const start = { runOn: "claude", readsBefore: 1 };
    await waitFor(() => expect(first.result.current).toMatchObject({ answered: 2, start }));
    expect(gateway.request).toHaveBeenCalledTimes(2);

    first.unmount();
    const second = renderHook(() => useSessionIndexRead(key), { wrapper: wrapperFor(gateway) });
    expect(second.result.current).toMatchObject({ answered: 2, start });
  });
});
