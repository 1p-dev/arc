/** @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import type { RawChatMessage } from "@/lib/message-converter";
import {
  IDLE_LIVE_STATE,
  LIVE_COMPACTION_CAP_MS,
  LIVE_COMPACTION_HOLD_MS,
  LIVE_COMPACTION_POLL_MS,
  LIVE_COMPACTION_SETTLE_MS,
  reduceLiveCompaction,
  useLiveCompaction,
  type LiveAction,
  type LiveState,
} from "@/hooks/useLiveCompaction";

/**
 * The tab's live record of a compaction (hooks/useLiveCompaction.ts): fed by this tab's own `/compact`, the
 * runtime's start and end of an episode and the chat's activity; cleared by every way it can end, so no order of
 * signals leaves a card that never goes away. The reducer is pure and is tested in every order; the hook adds the
 * hold, the poll, the cap and the hand-over to the durable entries.
 */

const run = (actions: LiveAction[], from: LiveState = IDLE_LIVE_STATE) => actions.reduce(reduceLiveCompaction, from);
const sent = (at = 1_000): LiveAction => ({ type: "send", at });
const start = (episodeId: string | null, over: Partial<Extract<LiveAction, { type: "start" }>> = {}): LiveAction => ({
  type: "start",
  at: 2_000,
  episodeId,
  ...over,
});
const end = (episodeId: string | null, completed = false): LiveAction => ({ type: "end", at: 4_000, episodeId, completed });
const compacting = (at = 3_000): LiveAction => ({ type: "compacting", at });
const quiet: LiveAction = { type: "quiet" };

describe("the live record: what makes it", () => {
  it("is the first stage from this tab's own /compact, asked for by the person", () => {
    const state = run([sent()]);
    expect(state.live).toEqual({ stage: "requested", requestSource: "user" });
    expect(state.origin).toBe("send");
  });

  it("moves to running with the episode id when the runtime announces the start, and keeps who asked", () => {
    const state = run([sent(), start("cmp-1", { requestSource: "user" })]);
    expect(state.live).toEqual({ operationId: "cmp-1", stage: "running", requestSource: "user" });
    // The record is still the send's, which its final ends.
    expect(state.origin).toBe("send");
  });

  it("is made by a start alone, for a compaction nobody here asked for, with what the start says of who asked", () => {
    expect(run([start("cmp-2", { requestSource: "auto", autoCause: "idle" })]).live).toEqual({
      operationId: "cmp-2",
      stage: "running",
      requestSource: "auto",
      autoCause: "idle",
    });
  });

  it("is made by the chat's activity saying one is under way, with no episode known", () => {
    const state = run([compacting()]);
    expect(state.live).toEqual({ stage: "running" });
    expect(state.origin).toBe("activity");
  });

  it("takes a start that names no episode for activity", () => {
    expect(run([start(null)]).live).toEqual({ stage: "running" });
  });

  it("does not start a second record while one is shown: a /compact sent into a compaction joins it", () => {
    const joined = run([start("cmp-1"), sent()]);
    expect(joined.live).toEqual({ operationId: "cmp-1", stage: "running" });
    expect(joined.origin).toBe("event");
  });

  it("names its episode once, and is replaced by a start for another, whose end was missed", () => {
    const named = run([sent(), start("cmp-1")]);
    expect(reduceLiveCompaction(named, start("cmp-1"))).toBe(named);
    const replaced = reduceLiveCompaction(named, start("cmp-2", { requestSource: "agent" }));
    expect(replaced.live).toEqual({ operationId: "cmp-2", stage: "running", requestSource: "agent" });
    expect(replaced.origin).toBe("event");
  });

  it("goes to running when a frame or the activity says the compaction is under way, before the start is heard", () => {
    const state = run([sent(), compacting()]);
    expect(state.live).toEqual({ stage: "running", requestSource: "user" });
  });
});

describe("the live record: what ends it", () => {
  it("is ended by the end of its episode, whatever the outcome, and not by another episode's", () => {
    const shown = run([sent(), start("cmp-1")]);
    expect(reduceLiveCompaction(shown, end("cmp-0"))).toBe(shown);
    expect(reduceLiveCompaction(shown, end("cmp-1"))).toBe(IDLE_LIVE_STATE);
  });

  it("is ended when the start and the end arrive in one batch, so an instant skip leaves nothing", () => {
    expect(run([start("cmp-1"), end("cmp-1")])).toBe(IDLE_LIVE_STATE);
    expect(run([sent(), start("cmp-1"), end("cmp-1")])).toBe(IDLE_LIVE_STATE);
  });

  it("is not ended by an end that comes first, before its own start: nothing says whose it is", () => {
    // A send whose episode is not yet named keeps waiting for its own, and its send's final.
    const shown = run([sent()]);
    expect(reduceLiveCompaction(shown, end("cmp-9"))).toBe(shown);
  });

  it("is ended by any end when it came from activity and names no episode", () => {
    expect(run([compacting(), end("cmp-1")])).toBe(IDLE_LIVE_STATE);
  });

  it("is ended by the send's final or error, and only a send's", () => {
    expect(run([sent(), { type: "settled", outcome: "final" }])).toBe(IDLE_LIVE_STATE);
    expect(run([sent(), start("cmp-1"), { type: "settled", outcome: "error" }])).toBe(IDLE_LIVE_STATE);
    const announced = run([start("cmp-1")]);
    expect(reduceLiveCompaction(announced, { type: "settled", outcome: "final" })).toBe(announced);
  });

  it("lets go of a request that announced nothing when the long wait for the send runs out, and of nothing else", () => {
    expect(run([sent(), { type: "settled", outcome: "timeout" }])).toBe(IDLE_LIVE_STATE);
    const running = run([sent(), start("cmp-1")]);
    expect(reduceLiveCompaction(running, { type: "settled", outcome: "timeout" })).toBe(running);
  });

  it("is ended by a durable entry of its episode that ends it", () => {
    expect(run([start("cmp-1"), { type: "durable" }])).toBe(IDLE_LIVE_STATE);
  });

  it("is ended by the end of a compacting frame or of the run it was in, when no start named its episode", () => {
    expect(run([compacting(), { type: "stopped" }])).toBe(IDLE_LIVE_STATE);
    // A named episode has its own end, and a request this tab sent has its send's.
    const named = run([start("cmp-1")]);
    expect(reduceLiveCompaction(named, { type: "stopped" })).toBe(named);
    const requested = run([sent()]);
    expect(reduceLiveCompaction(requested, { type: "stopped" })).toBe(requested);
    expect(reduceLiveCompaction(IDLE_LIVE_STATE, { type: "stopped" })).toBe(IDLE_LIVE_STATE);
  });

  it("is ended by a chat switch", () => {
    expect(run([sent(), start("cmp-1"), { type: "reset" }])).toBe(IDLE_LIVE_STATE);
    expect(reduceLiveCompaction(IDLE_LIVE_STATE, { type: "reset" })).toBe(IDLE_LIVE_STATE);
  });

  it("is ended by the cap, above the runtime's own limits", () => {
    expect(LIVE_COMPACTION_CAP_MS).toBeGreaterThan(15 * 60_000);
    const shown = run([start("cmp-1", { at: 5_000 })]);
    expect(reduceLiveCompaction(shown, { type: "expire", at: 5_000 + LIVE_COMPACTION_CAP_MS })).toBe(shown);
    expect(reduceLiveCompaction(shown, { type: "expire", at: 5_001 + LIVE_COMPACTION_CAP_MS })).toBe(IDLE_LIVE_STATE);
  });
});

describe("a compaction that was made", () => {
  // The runtime publishes the end before the tab has read the entries the call wrote. Clearing at the end left the chat
  // with no card for that moment, between the live one and the one the entries draw.
  const ended = run([sent(), start("cmp-1"), end("cmp-1", true)]);

  it("keeps its card at its end, for its entries to be read, and no longer counts as compacting", () => {
    expect(ended.live).toEqual({ operationId: "cmp-1", stage: "running", requestSource: "user" });
    expect(ended.endedAt).toBe(4_000);
  });

  it("is ended by its entries, or by the settle time, whichever is first", () => {
    expect(reduceLiveCompaction(ended, { type: "durable" })).toBe(IDLE_LIVE_STATE);
    expect(reduceLiveCompaction(ended, { type: "expire", at: 4_000 + LIVE_COMPACTION_SETTLE_MS })).toBe(ended);
    expect(reduceLiveCompaction(ended, { type: "expire", at: 4_001 + LIVE_COMPACTION_SETTLE_MS })).toBe(IDLE_LIVE_STATE);
  });

  it("is not revived by a reading or a start that is only a moment old, and is replaced by another episode's start", () => {
    expect(reduceLiveCompaction(ended, compacting())).toBe(ended);
    expect(reduceLiveCompaction(ended, quiet)).toBe(ended);
    expect(reduceLiveCompaction(ended, start("cmp-1"))).toBe(ended);
    expect(reduceLiveCompaction(ended, end("cmp-1", true))).toBe(ended);
    expect(reduceLiveCompaction(ended, start("cmp-2")).live).toMatchObject({ operationId: "cmp-2", stage: "running" });
    expect(reduceLiveCompaction(ended, start("cmp-2")).endedAt).toBe(0);
  });

  it("is let go at once by the send's final, which comes after the entries are read", () => {
    expect(reduceLiveCompaction(ended, { type: "settled", outcome: "final" })).toBe(IDLE_LIVE_STATE);
  });

  it("is not waited for when it did nothing: a skip, a refusal or a failure leaves no entries to wait for", () => {
    expect(run([start("cmp-1"), end("cmp-1", false)])).toBe(IDLE_LIVE_STATE);
  });
});

describe("the backstop's quiet readings", () => {
  it("ends an announced compaction only after two in a row, since the chat reads quiet a little before the end arrives", () => {
    const shown = run([start("cmp-1")]);
    const once = reduceLiveCompaction(shown, quiet);
    expect(once.live).toEqual(shown.live);
    expect(once.quiet).toBe(1);
    expect(reduceLiveCompaction(once, quiet)).toBe(IDLE_LIVE_STATE);
  });

  it("does not end it on one quiet reading that comes just before its end, which then ends it", () => {
    const gap = reduceLiveCompaction(run([start("cmp-1")]), quiet);
    expect(reduceLiveCompaction(gap, end("cmp-1"))).toBe(IDLE_LIVE_STATE);
  });

  it("starts counting again whenever a compaction is seen", () => {
    const once = reduceLiveCompaction(run([start("cmp-1")]), quiet);
    const seen = reduceLiveCompaction(once, compacting());
    expect(seen.quiet).toBe(0);
    expect(reduceLiveCompaction(seen, quiet).quiet).toBe(1);
  });

  it("leaves a request this tab sent that the runtime has not announced to its send", () => {
    const requested = run([sent()]);
    expect(reduceLiveCompaction(reduceLiveCompaction(requested, quiet), quiet)).toBe(requested);
  });
});

function row(state: string, operationId: string, seq: number): RawChatMessage {
  return {
    role: "system",
    content: `[system] Conversation compaction ${state}.`,
    messageId: `${state}-${seq}`,
    transcriptSeqs: [seq],
    entryLocators: [{ entryId: `${state}-${seq}` }],
    system: { type: "compaction", severity: "info", data: { source: "compaction", event: "status", state, operationId } },
  } as RawChatMessage;
}

describe("the hook", () => {
  let activity: { compacting: boolean };
  const gateway = {
    request: vi.fn(async (method: string) =>
      method === "chat.activity"
        ? { ok: true, payload: { sessionActivity: { compacting: activity.compacting, active: false } } }
        : { ok: true, payload: {} },
    ),
  } as unknown as GatewayClient;

  beforeEach(() => {
    vi.useFakeTimers();
    activity = { compacting: true };
    (gateway.request as ReturnType<typeof vi.fn>).mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const setup = (messages: readonly RawChatMessage[] = [], sessionKey = "agent:main:chat-1") =>
    renderHook((props: { messages: readonly RawChatMessage[]; sessionKey: string }) =>
      useLiveCompaction({ gateway, sessionKey: props.sessionKey, messages: props.messages }),
      { initialProps: { messages, sessionKey } },
    );

  it("holds the card back about 400 ms, while the rest of the chat stands down at once", () => {
    const { result } = setup();
    act(() => result.current.begin());

    expect(result.current.live).toMatchObject({ stage: "requested" });
    expect(result.current.card).toBeNull();
    act(() => {
      vi.advanceTimersByTime(LIVE_COMPACTION_HOLD_MS - 1);
    });
    expect(result.current.card).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.card).toMatchObject({ stage: "requested", requestSource: "user" });
  });

  it("never shows a card for a compaction that is over within the hold", () => {
    const { result } = setup();
    act(() => result.current.begin());
    act(() => {
      vi.advanceTimersByTime(150);
    });
    act(() => result.current.settle("final"));
    act(() => {
      vi.advanceTimersByTime(1_000);
    });

    expect(result.current.live).toBeNull();
    expect(result.current.card).toBeNull();
  });

  it("keeps the card of a compaction that was made until its entries land, and no longer stands the chat down for it", () => {
    const { result, rerender } = setup();
    act(() => result.current.onStart({ episodeId: "cmp-1", requestSource: "user" }));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(result.current.compacting).toBe(true);

    act(() => result.current.onEnd({ episodeId: "cmp-1", completed: true }));
    expect(result.current.compacting, "the chat is no longer working for it").toBe(false);
    expect(result.current.card, "the card stays for its entries").toMatchObject({ operationId: "cmp-1" });

    // The entries are read: the card hands over to them.
    rerender({
      messages: [row("requested", "cmp-1", 10), row("running", "cmp-1", 11), row("completed", "cmp-1", 13)],
      sessionKey: "agent:main:chat-1",
    });
    expect(result.current.card).toBeNull();
  });

  it("lets go of a compaction that was made when its entries never come, after the settle time", () => {
    const { result } = setup();
    act(() => result.current.onStart({ episodeId: "cmp-1" }));
    act(() => result.current.onEnd({ episodeId: "cmp-1", completed: true }));
    act(() => {
      vi.advanceTimersByTime(LIVE_COMPACTION_SETTLE_MS - 100);
    });
    expect(result.current.live).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(result.current.live).toBeNull();
  });

  it("follows the send, the announced start and the announced end", () => {
    const { result } = setup();
    act(() => result.current.begin());
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(result.current.card?.stage).toBe("requested");

    act(() => result.current.onStart({ sessionKey: "agent:main:chat-1", episodeId: "cmp-1", requestSource: "user" }));
    expect(result.current.card).toEqual({ operationId: "cmp-1", stage: "running", requestSource: "user" });

    act(() => result.current.onEnd({ sessionKey: "agent:main:chat-1", episodeId: "cmp-1", completed: false, benign: true }));
    expect(result.current.live).toBeNull();
    expect(result.current.card).toBeNull();
  });

  it("reads the chat's activity every ten seconds for an announced compaction, and ends it on two quiet readings", async () => {
    const { result } = setup();
    act(() => result.current.onStart({ episodeId: "cmp-1" }));
    activity = { compacting: false };

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_COMPACTION_POLL_MS);
    });
    expect(result.current.live).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_COMPACTION_POLL_MS);
    });
    expect(result.current.live).toBeNull();
  });

  it("does not read the activity for a request that is still only this tab's send", async () => {
    const { result } = setup();
    act(() => result.current.begin());
    activity = { compacting: false };

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_COMPACTION_POLL_MS * 3);
    });

    expect(gateway.request).not.toHaveBeenCalled();
    expect(result.current.live).toMatchObject({ stage: "requested" });
  });

  it("hands over to the durable entries once one of them ends the episode, and not for the first", () => {
    const { result, rerender } = setup([]);
    act(() => result.current.onStart({ episodeId: "cmp-1" }));

    // The runtime's own order: requested, running, then the compaction, then completed.
    rerender({ messages: [row("requested", "cmp-1", 10), row("running", "cmp-1", 11)], sessionKey: "agent:main:chat-1" });
    expect(result.current.live).not.toBeNull();
    rerender({
      messages: [row("requested", "cmp-1", 10), row("running", "cmp-1", 11), row("completed", "cmp-1", 13)],
      sessionKey: "agent:main:chat-1",
    });
    expect(result.current.live).toBeNull();
  });

  it("does not take another episode's entries for its own", () => {
    const { result, rerender } = setup([]);
    act(() => result.current.onStart({ episodeId: "cmp-2" }));
    rerender({ messages: [row("completed", "cmp-1", 3)], sessionKey: "agent:main:chat-1" });
    expect(result.current.live).not.toBeNull();
  });

  it("starts again when the chat changes", () => {
    const { result, rerender } = setup();
    act(() => result.current.onStart({ episodeId: "cmp-1" }));
    expect(result.current.live).not.toBeNull();

    rerender({ messages: [], sessionKey: "agent:main:chat-2" });

    expect(result.current.live).toBeNull();
  });

  it("is ended by the cap whatever else is said", async () => {
    const { result } = setup();
    act(() => result.current.onStart({ episodeId: "cmp-1" }));
    // The chat keeps saying it is compacting, so only the cap can end it.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_COMPACTION_CAP_MS + 2_000);
    });
    expect(result.current.live).toBeNull();
  });

  it("is made by activity for a tab opened in the middle of a compaction, and ended by the next end", () => {
    const { result } = setup();
    act(() => result.current.onCompacting());
    expect(result.current.live).toEqual({ stage: "running" });
    act(() => result.current.onEnd({ episodeId: "cmp-3" }));
    expect(result.current.live).toBeNull();
  });

  it("reads the start's own facts and no more", () => {
    const { result } = setup();
    act(() =>
      result.current.onStart({ episodeId: " cmp-4 ", requestSource: "auto", autoCause: "overflow", noise: "x" }),
    );
    expect(result.current.live).toEqual({ operationId: "cmp-4", stage: "running", requestSource: "auto", autoCause: "overflow" });

    act(() => result.current.onEnd(undefined));
    expect(result.current.live).not.toBeNull();
  });
});
