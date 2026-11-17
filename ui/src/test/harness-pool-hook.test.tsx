/** @vitest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { forgetHarnessPools, useHarnessPool, type HarnessPoolView } from "@/gateway/harnessPool";

/**
 * `useHarnessPool` reads one harness's pool. The page changes harness by changing the address, so an answer for the
 * harness the page has left can land after the new one is on screen: it must never be shown, or written to, as the
 * new harness's.
 */

const state = vi.hoisted(() => ({
  gateway: { request: vi.fn(), on: vi.fn(() => () => {}) },
}));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/gateway/useVisiblePolling", () => ({ useVisiblePolling: vi.fn() }));

const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
const view = (harness: string): HarnessPoolView => ({
  harness,
  scope: `harness:${harness}`,
  rule: null,
  onLimit: "fallover",
  pools: [],
  sessions: [],
  now: NOW,
});

type Answer = { resolve: (payload: unknown) => void; reject: (error: unknown) => void };

/** Each read waits until the test answers it, in the order it chooses. */
function heldReads() {
  const reads = new Map<string, Answer[]>();
  state.gateway.request.mockImplementation(
    (_method: string, params: { harness: string }) =>
      new Promise((resolve) => {
        const list = reads.get(params.harness) ?? [];
        list.push({ resolve: (payload) => resolve({ ok: true, payload }), reject: (error) => resolve({ ok: false, error }) });
        reads.set(params.harness, list);
      }),
  );
  return reads;
}

beforeEach(() => {
  forgetHarnessPools();
  state.gateway.request.mockReset();
});

describe("useHarnessPool", () => {
  it("never shows a late answer for the harness it has left as the new harness's", async () => {
    const reads = heldReads();
    const { result, rerender } = renderHook(({ harness }) => useHarnessPool(harness), { initialProps: { harness: "claude" } });
    await waitFor(() => expect(reads.get("claude")).toHaveLength(1));

    rerender({ harness: "codex" });
    await waitFor(() => expect(reads.get("codex")).toHaveLength(1));
    // Claude's answer lands after the page is on Codex, and before Codex's own.
    await act(async () => reads.get("claude")![0].resolve(view("claude")));
    expect(result.current.view).toBeNull();

    await act(async () => reads.get("codex")![0].resolve(view("codex")));
    expect(result.current.view?.harness).toBe("codex");
  });

  it("does not put the old harness's failure on the new one", async () => {
    const reads = heldReads();
    const { result, rerender } = renderHook(({ harness }) => useHarnessPool(harness), { initialProps: { harness: "claude" } });
    await waitFor(() => expect(reads.get("claude")).toHaveLength(1));
    rerender({ harness: "codex" });
    await waitFor(() => expect(reads.get("codex")).toHaveLength(1));
    await act(async () => reads.get("claude")![0].reject({ message: "claude failed" }));
    expect(result.current.error).toBeNull();
  });

  it("shows a revisited harness from what it last read while the new read is out", async () => {
    const reads = heldReads();
    const { result, rerender } = renderHook(({ harness }) => useHarnessPool(harness), { initialProps: { harness: "claude" } });
    await waitFor(() => expect(reads.get("claude")).toHaveLength(1));
    await act(async () => reads.get("claude")![0].resolve(view("claude")));
    rerender({ harness: "codex" });
    expect(result.current.view).toBeNull();
    rerender({ harness: "claude" });
    // In the same commit, with no frame of nothing: the read for it is still out.
    expect(result.current.view?.harness).toBe("claude");
  });
});
