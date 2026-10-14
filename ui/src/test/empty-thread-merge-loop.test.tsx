/** @vitest-environment jsdom */

// An empty chat was re-running the transcript merge (`merge:no-overlay
// server=0`) and `convertToThreadMessages` (`convert 0/0 msgs`) at about
// 200 Hz on mai: a CPU burn on every new chat, and a flood that evicted the
// 2000-event debug buffer in ten seconds.
//
// `mergedMessages` re-runs only when its inputs change identity, and the
// converter re-runs only when `messages` changes identity. Two things turned
// a no-op into that work:
//
//   - the "nothing here" resets handed React a FRESH `[]` for a list that was
//     already empty. `Object.is([], [])` is false, so React treats it as a
//     state change and re-renders: `loadEntryWindow` cleared the navigation
//     window unconditionally, and the session-change reset cleared both lists
//     the same way;
//   - `transformedServer` mapped unconditionally, so every re-run allocated a
//     new array even when the strip transform changed nothing. That is the
//     amplifier: any upstream identity churn became a new `messages` array, a
//     re-convert and a thread re-render.
//
// These tests count merge runs from the debug trace and pin `messages`
// identity, which is exactly the converter's input. The non-empty control
// pins that a real change still merges, and that a populated navigation
// window is still cleared.

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useChatSync } from "@/hooks/useChatSync";
import { chatDebug } from "@/lib/chat-debug";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

type Row = Record<string, unknown>;
type RpcResponse = { ok: boolean; payload?: unknown; error?: unknown };

class MergeCountGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://gateway";
  snapshot: { bootedAtMs?: number } | null = null;
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = {
    methods: ["chat.history.page"],
    events: [],
  };
  rows: Row[] = [];
  private subs = new Map<string, Set<(payload: unknown) => void>>();

  request = vi.fn(async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<RpcResponse> => {
    if (method === "chat.history.page") {
      // An "around this entry" page is the entry-window request; it finds
      // nothing in these chats, which is the no-op path under test.
      if (params.aroundEntryId) return { ok: false, error: { code: "not_found" } };
      return {
        ok: true,
        payload: {
          sessionId: "session-1",
          messages: this.rows,
          hasMore: false,
          oldestSeq: this.rows.length > 0 ? 1 : null,
          latestSeq: this.rows.length,
          totalCount: this.rows.length,
          lineage: "lineage-1",
          throughSeq: this.rows.length,
          rev: JSON.stringify(this.rows),
          status: null,
          activeRunId: null,
        },
      };
    }
    if (method === "chat.activity") {
      return {
        ok: true,
        payload: {
          status: null,
          activeRunId: null,
          sessionActivity: { state: "idle", active: false },
        },
      };
    }
    return { ok: true, payload: {} };
  });

  on(event: string, cb: (payload: unknown) => void) {
    let set = this.subs.get(event);
    if (!set) {
      set = new Set();
      this.subs.set(event, set);
    }
    set.add(cb);
    return () => set.delete(cb);
  }

  subscribe(event: string, cb: (payload: unknown) => void) {
    return this.on(event, cb);
  }

  onStatus() {
    return () => {};
  }

  emit(event: string, payload: unknown) {
    for (const cb of this.subs.get(event) ?? []) cb(payload);
  }
}

function createWrapper(gateway: MergeCountGateway) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <GatewayContext.Provider value={gateway as never}>
        {children}
      </GatewayContext.Provider>
    );
  };
}

/** The chat surface always passes a strip transform (artifact directives never
 *  reach the bubble), so the memo under test runs its map branch. */
const options = {
  agentId: "test",
  stripAssistantText: (text: string) => text,
};

function countMerges(): number {
  return chatDebug.getEvents().filter((event) => event.label.startsWith("merge:")).length;
}

function durableRow(seq: number): Row {
  return {
    role: "assistant",
    content: `row ${seq}`,
    __playerOne: { id: `row-${seq}`, seq },
  };
}

beforeEach(() => {
  window.localStorage.clear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  chatDebug.enable();
});

afterEach(() => {
  chatDebug.disable();
  chatDebug.clear();
  vi.restoreAllMocks();
});

describe("an empty thread does not re-merge for nothing", () => {
  it("keeps one merge across repeated entry-window requests that clear nothing", async () => {
    const gateway = new MergeCountGateway();
    const { result } = renderHook(
      () => useChatSync("agent:test:aa:empty-entry-window", options),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const before = result.current.messages;
    chatDebug.clear();
    for (let i = 0; i < 20; i++) {
      await act(async () => {
        await result.current.loadEntryWindow({ entryId: `entry-${i}` });
      });
    }

    expect(countMerges()).toBe(0);
    expect(result.current.messages).toBe(before);
  });

  it("keeps one merge when the session key changes under an empty transcript", async () => {
    const gateway = new MergeCountGateway();
    const { result, rerender } = renderHook(
      ({ sessionKey }: { sessionKey: string }) => useChatSync(sessionKey, options),
      {
        wrapper: createWrapper(gateway),
        initialProps: { sessionKey: "agent:test:aa:empty-key-0" },
      },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    const before = result.current.messages;
    chatDebug.clear();
    for (let i = 1; i <= 10; i++) {
      await act(async () => {
        rerender({ sessionKey: `agent:test:aa:empty-key-${i}` });
      });
    }

    // The session-change reset clears older and navigation pages. Both were
    // already empty, so nothing the operator can see changed and nothing
    // downstream should have been recomputed.
    expect(countMerges()).toBe(0);
    expect(result.current.messages).toBe(before);
  });
});

describe("a non-empty thread is unaffected", () => {
  it("merges once for one durable row, and keeps identity when nothing changes", async () => {
    const gateway = new MergeCountGateway();
    gateway.rows = [durableRow(1)];
    const { result } = renderHook(
      () => useChatSync("agent:test:aa:non-empty-control", options),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));

    const before = result.current.messages;
    chatDebug.clear();
    await act(async () => {
      await result.current.loadEntryWindow({ entryId: "entry-x" });
    });
    expect(countMerges()).toBe(0);
    expect(result.current.messages).toBe(before);

    // One incoming durable row is one merge, and the row is rendered.
    chatDebug.clear();
    await act(async () => {
      gateway.emit("session.message", {
        sessionKey: "agent:test:aa:non-empty-control",
        message: {
          role: "assistant",
          content: "row 2",
          __playerOne: { id: "row-2", seq: 2 },
        },
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(2));
    expect(countMerges()).toBe(1);
    expect(JSON.stringify(result.current.messages)).toContain("row 2");
  });

  it("still clears a populated navigation window on the next entry-window request", async () => {
    const gateway = new MergeCountGateway();
    gateway.rows = [durableRow(1), durableRow(2)];
    const { result } = renderHook(
      () => useChatSync("agent:test:aa:navigation-window", options),
      { wrapper: createWrapper(gateway) },
    );
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    await waitFor(() => expect(result.current.messages).toHaveLength(2));

    // Land a navigation window, then prove the next request clears it.
    gateway.request.mockImplementationOnce(async () => ({
      ok: true,
      payload: {
        sessionId: "session-1",
        messages: [durableRow(7)],
        hasMore: false,
        oldestSeq: 7,
        latestSeq: 7,
        totalCount: 7,
        lineage: "lineage-1",
        throughSeq: 7,
        rev: "navigation",
        resolution: null,
      },
    }));
    await act(async () => {
      await result.current.loadEntryWindow({ entryId: "row-7" });
    });
    await waitFor(() => expect(JSON.stringify(result.current.messages)).toContain("row 7"));

    await act(async () => {
      await result.current.loadEntryWindow({ entryId: "entry-missing" });
    });
    expect(JSON.stringify(result.current.messages)).not.toContain("row 7");
  });
});
