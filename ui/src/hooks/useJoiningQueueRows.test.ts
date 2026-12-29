import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RawChatMessage } from "@/lib/message-converter";
import type { QueueSnapshot, ServerComposerQueueItem } from "@/lib/server-composer-queue";
import { hasThreadBubble, LONGEST_JOIN_MS, stillJoining, useJoiningQueueRows, withJoiningRows } from "./useJoiningQueueRows";

const item = (id: string): ServerComposerQueueItem => ({
  deliveryId: `delivery-${id}`,
  idempotencyKey: id,
  kind: "message",
  state: "steered",
  text: `message ${id}`,
  cancellable: true,
  editable: true,
  agentRead: false,
  createdAt: 1,
  updatedAt: 1,
});
const queue = (...ids: string[]): QueueSnapshot => ({ sessionKey: "chat", paused: false, pauseReason: null, revision: 1, items: ids.map(item) });
const bubble = (clientId: string) => ({ role: "user", content: "hello", clientId }) as unknown as RawChatMessage;

describe("withJoiningRows", () => {
  const ids = (rows: ServerComposerQueueItem[]) => rows.map((row) => row.idempotencyKey);

  it("puts a joining message before the queue", () => {
    expect(ids(withJoiningRows([item("a")], [item("b")]))).toEqual(["a", "b"]);
  });

  it("shows a message the server lists again once, as the server's row", () => {
    const listed = item("a");
    expect(withJoiningRows([{ ...item("a"), agentRead: true }], [listed, item("b")])).toEqual([listed, item("b")]);
  });

});

describe("stillJoining", () => {
  it("drops the row once the bubble has landed", () => {
    expect(stillJoining([item("a"), item("b")], (id) => id === "a").map((row) => row.idempotencyKey)).toEqual(["b"]);
  });

  it("is the same array while nothing in it changes", () => {
    const joining = [item("a")];
    expect(stillJoining(joining, () => false)).toBe(joining);
    expect(stillJoining(joining, () => true)).toBe(stillJoining([], () => false));
  });
});

describe("useJoiningQueueRows", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("keeps the row of a message whose bubble is held, with nothing left to do to it", () => {
    const { result } = renderHook(() => useJoiningQueueRows("chat"));
    act(() => {
      result.current.bubbleHeld(bubble("a"));
      result.current.queueChanged(queue("a", "b"), queue("b"));
    });
    expect(result.current.joining.map((row) => row.idempotencyKey)).toEqual(["a"]);
    expect(result.current.joining[0]).toMatchObject({ agentRead: true, editable: false, cancellable: false });
  });

  it("lets a removed message go at once", () => {
    const { result } = renderHook(() => useJoiningQueueRows("chat"));
    act(() => result.current.queueChanged(queue("a"), queue()));
    expect(result.current.joining).toEqual([]);
  });

  it("gives up on a bubble that never lands", () => {
    const { result } = renderHook(() => useJoiningQueueRows("chat"));
    act(() => {
      result.current.bubbleHeld(bubble("a"));
      result.current.queueChanged(queue("a"), queue());
    });
    act(() => void vi.advanceTimersByTime(LONGEST_JOIN_MS));
    expect(result.current.joining).toEqual([]);
  });

  it("takes nothing into another chat", () => {
    const { result, rerender } = renderHook(({ chat }) => useJoiningQueueRows(chat), { initialProps: { chat: "chat" } });
    act(() => {
      result.current.bubbleHeld(bubble("a"));
      result.current.queueChanged(queue("a"), queue());
    });
    rerender({ chat: "other" });
    expect(result.current.joining).toEqual([]);
  });

  it("keeps a row whose bubble just landed in the transcript before the store publishes it", () => {
    const { result } = renderHook(() => useJoiningQueueRows("chat"));
    act(() => result.current.queueChanged(queue("a", "b"), queue("b"), (id) => id === "a"));
    expect(result.current.joining.map((row) => row.idempotencyKey)).toEqual(["a"]);
    expect(result.current.joining[0]).toMatchObject({ agentRead: true, editable: false, cancellable: false });
  });
});

describe("hasThreadBubble", () => {
  it("matches the converter's client-id bubble id and its deduplication suffix", () => {
    expect(hasThreadBubble([{ id: "msg-client-queued-1" }], "queued-1")).toBe(true);
    expect(hasThreadBubble([{ id: "msg-client-queued-1~row-9" }], "queued-1")).toBe(true);
    expect(hasThreadBubble([{ id: "msg-client-a%2Fb" }], "a/b")).toBe(true);
    expect(hasThreadBubble([{ id: "msg-client-queued-10" }], "queued-1")).toBe(false);
    expect(hasThreadBubble([{ id: "msg-seq-4" }], "queued-1")).toBe(false);
  });
});
