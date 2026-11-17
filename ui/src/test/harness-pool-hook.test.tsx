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
  list: [],
  addable: [],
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

  it("keeps the first read of the harness it is on when a read of the one it has left lands (a write finishing on the old tab)", async () => {
    const reads = heldReads();
    const { result, rerender } = renderHook(({ harness }) => useHarnessPool(harness), { initialProps: { harness: "claude" } });
    await waitFor(() => expect(reads.get("claude")).toHaveLength(1));
    const reloadClaude = result.current.reload;
    rerender({ harness: "codex" });
    await waitFor(() => expect(reads.get("codex")).toHaveLength(1));
    // A list edit that was out on Claude's tab finishes and reads Claude's pool again, while Codex's first read is out.
    void reloadClaude();
    await waitFor(() => expect(reads.get("claude")).toHaveLength(2));
    await act(async () => reads.get("codex")![0].resolve(view("codex")));
    expect(result.current.view?.harness).toBe("codex");
  });

  it("says whether a read was answered: true for an answer, false for a failure", async () => {
    const reads = heldReads();
    const { result } = renderHook(() => useHarnessPool("claude"));
    await waitFor(() => expect(reads.get("claude")).toHaveLength(1));
    await act(async () => reads.get("claude")![0].resolve(view("claude")));
    let answered: boolean | undefined;
    await act(async () => {
      const read = result.current.reload();
      await waitFor(() => expect(reads.get("claude")).toHaveLength(2));
      reads.get("claude")![1].resolve(view("claude"));
      answered = await read;
    });
    expect(answered).toBe(true);
    let failed: boolean | undefined;
    await act(async () => {
      const read = result.current.reload();
      await waitFor(() => expect(reads.get("claude")).toHaveLength(3));
      reads.get("claude")![2].reject({ message: "no" });
      failed = await read;
    });
    expect(failed).toBe(false);
  });
});
