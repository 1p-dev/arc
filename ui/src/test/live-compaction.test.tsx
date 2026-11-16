/** @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import type { RawChatMessage } from "@/lib/message-converter";
import {
  IDLE_LIVE_STATE,
  compactionSupersedes,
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
const compacting = (at = 3_000, episodeId?: string | null): LiveAction => ({
  type: "compacting",
  at,
  ...(episodeId === undefined ? {} : { episodeId }),
});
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

  it("is named by the activity when the runtime says which episode is under way, for a tab opened in the middle of one", () => {
    const state = run([compacting(3_000, "cmp-9")]);
    expect(state.live).toEqual({ operationId: "cmp-9", stage: "running" });
    expect(state.origin).toBe("activity");
    // A reading that names no episode (an older runtime, a frame) is the same as before.
    expect(run([compacting(3_000, null)]).live).toEqual({ stage: "running" });
  });

  it("is named by a reading after it was made unnamed, and keeps what it knew and where it came from", () => {
    const frame = run([compacting()]);
    expect(reduceLiveCompaction(frame, compacting(3_500, "cmp-9")).live).toEqual({ operationId: "cmp-9", stage: "running" });
    const sentRecord = run([sent(), compacting(3_500, "cmp-9")]);
    expect(sentRecord.live).toEqual({ operationId: "cmp-9", stage: "running", requestSource: "user" });
    expect(sentRecord.origin).toBe("send");
    // The same name again says nothing new.
    const named = run([compacting(3_000, "cmp-9")]);
    expect(reduceLiveCompaction(named, compacting(3_500, "cmp-9"))).toBe(named);
  });

  it("is replaced by a reading for another episode, as for a start, and a reading does not revive an ended one", () => {
    const named = run([start("cmp-1")]);
    expect(reduceLiveCompaction(named, compacting(3_500, "cmp-2")).live).toEqual({ operationId: "cmp-2", stage: "running" });
    const ended = run([start("cmp-1"), end("cmp-1", true)]);
    expect(reduceLiveCompaction(ended, compacting(4_500, "cmp-1"))).toBe(ended);
    expect(reduceLiveCompaction(ended, compacting(4_500, "cmp-2")).live).toEqual({ operationId: "cmp-2", stage: "running" });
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
    // The runtime holds a chat "compacting" for 35 minutes (the in-flight mark), so the record outlasts it.
    expect(LIVE_COMPACTION_CAP_MS).toBeGreaterThan(35 * 60_000);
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

describe("which compaction in the transcript is the record's own end", () => {
  const edge = (seq: number, state: string) => ({ seq, state });
  const episode = (...edges: Array<[number, string]>) => ({ edges: edges.map(([seq, state]) => edge(seq, state)) });

  it("is one that has ended and none of whose entries stood at the position the record began at", () => {
    expect(compactionSupersedes([episode([7, "requested"], [8, "completed"])], 6, "event")).toBe(true);
    expect(compactionSupersedes([episode([7, "requested"], [8, "skipped"])], 6, "send")).toBe(true);
    // Still going: not an end.
    expect(compactionSupersedes([episode([7, "requested"], [8, "running"])], 6, "event")).toBe(false);
    expect(compactionSupersedes([], 6, "event")).toBe(false);
  });

  it("is by the episode's last state: a skip the compactor goes on from is not its end", () => {
    expect(compactionSupersedes([episode([7, "requested"], [8, "skipped"], [9, "running"])], 6, "event")).toBe(false);
    expect(compactionSupersedes([episode([7, "requested"], [8, "skipped"], [9, "running"], [10, "completed"])], 6, "event")).toBe(true);
  });

  it("is not an earlier compaction whose last entry was only read late", () => {
    const earlier = episode([3, "requested"], [4, "running"], [6, "completed"]);
    expect(compactionSupersedes([earlier], 5, "event")).toBe(false);
    expect(compactionSupersedes([earlier], 5, "send")).toBe(false);
    // ... even beside a new one that is still going.
    expect(compactionSupersedes([earlier, episode([7, "requested"], [8, "running"])], 5, "event")).toBe(false);
  });

  it("counts, for a record made from the chat's activity, the compaction already under way in the history it came with", () => {
    const underWay = episode([3, "requested"], [4, "running"], [6, "completed"]);
    expect(compactionSupersedes([underWay], 5, "activity")).toBe(true);
    // One that had ended before it, though, is not it.
    expect(compactionSupersedes([episode([1, "requested"], [2, "completed"], [6, "completed"])], 5, "activity")).toBe(false);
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

  describe("when the entries carry another id than the announcement", () => {
    // The runtime announces an episode under one id and may write its entries under another (a seam compaction's start is
    // the run's `:cache-call`, its entries the diagnostic's own), as a runtime before commit 9e3c3dfc61 did. A chat compacts
    // once at a time, so an entry that ends a compaction and was written after the record began is its end.
    const earlier = [
      { role: "user", content: "hello", messageId: "u1", transcriptSeqs: [1] } as RawChatMessage,
      { role: "assistant", content: "hi", messageId: "a1", transcriptSeqs: [2] } as RawChatMessage,
    ];
    const key = "agent:main:chat-1";

    it("hands over when a compaction ends that was written after the record began, whatever its id", () => {
      const { result, rerender } = setup(earlier);
      act(() => result.current.onStart({ episodeId: "run-1:cache-call" }));
      act(() => {
        vi.advanceTimersByTime(LIVE_COMPACTION_HOLD_MS + 1);
      });
      expect(result.current.card).not.toBeNull();

      // Open entries under the entries' own id: the record stays (the converter draws only the entries, see its tests).
      rerender({
        messages: [...earlier, row("requested", "run-1:local-7", 3), row("running", "run-1:local-7", 4)],
        sessionKey: key,
      });
      expect(result.current.live).not.toBeNull();
      expect(result.current.compacting).toBe(true);

      rerender({
        messages: [
          ...earlier,
          row("requested", "run-1:local-7", 3),
          row("running", "run-1:local-7", 4),
          row("completed", "run-1:local-7", 6),
        ],
        sessionKey: key,
      });
      expect(result.current.live).toBeNull();
      expect(result.current.card).toBeNull();
      expect(result.current.compacting).toBe(false);
    });

    it("hands over for a skipped compaction too, which writes a request and its skip and no more", () => {
      const { result, rerender } = setup(earlier);
      act(() => result.current.begin());
      rerender({
        messages: [...earlier, row("requested", "run-2:local-1", 3), row("skipped", "run-2:local-1", 4)],
        sessionKey: key,
      });
      expect(result.current.live).toBeNull();
    });

    it("does not take a compaction from before the record began for its end", () => {
      const history = [...earlier, row("requested", "cmp-old", 3), row("completed", "cmp-old", 4)];
      const { result, rerender } = setup(history);
      act(() => result.current.onStart({ episodeId: "cmp-new" }));
      rerender({ messages: [...history], sessionKey: key });
      expect(result.current.live).toMatchObject({ operationId: "cmp-new" });
      expect(result.current.compacting).toBe(true);
    });

    it("does not take the compactions of a history that was still loading for newer ones", () => {
      // Activity came before the history: the record began over an empty transcript, and the history that then loads is
      // the baseline, whatever compactions it holds.
      const { result, rerender } = setup([]);
      act(() => result.current.onCompacting());
      rerender({
        messages: [...earlier, row("requested", "cmp-old", 3), row("completed", "cmp-old", 4)],
        sessionKey: key,
      });
      expect(result.current.live).toEqual({ stage: "running" });
    });

    it("is not ended by a skipped entry that the compactor goes on from under the same id, and is by the episode's last state", () => {
      // The compact-only store can write `skipped` under the request's id and the separate compactor then carries on under
      // it (`running`, then `completed`): the first terminal state read is not the end.
      const { result, rerender } = setup(earlier);
      act(() => result.current.onStart({ episodeId: "run-5:cache-call" }));
      const skipped = [...earlier, row("requested", "run-5:local-1", 3), row("skipped", "run-5:local-1", 4)];
      rerender({ messages: [...skipped, row("running", "run-5:local-1", 5)], sessionKey: key });
      expect(result.current.live).not.toBeNull();
      expect(result.current.compacting).toBe(true);
      rerender({ messages: [...skipped, row("running", "run-5:local-1", 5), row("completed", "run-5:local-1", 6)], sessionKey: key });
      expect(result.current.live).toBeNull();
    });

    it("is not ended by an earlier compaction whose last entry was only read late", () => {
      // The tab read the earlier compaction's `requested` and `running` before the record began; its `completed` arrives
      // after. It has entries from before the record, so it is not the record's compaction.
      const old = [...earlier, row("requested", "cmp-old", 3), row("running", "cmp-old", 4)];
      const { result, rerender } = setup(old);
      act(() => result.current.onStart({ episodeId: "cmp-new" }));
      rerender({ messages: [...old, row("completed", "cmp-old", 6)], sessionKey: key });
      expect(result.current.live).toMatchObject({ operationId: "cmp-new" });
      expect(result.current.compacting).toBe(true);
      // The new compaction's own entries, all written after, end it.
      rerender({
        messages: [...old, row("completed", "cmp-old", 6), row("requested", "cmp-new:local", 7), row("completed", "cmp-new:local", 8)],
        sessionKey: key,
      });
      expect(result.current.live).toBeNull();
    });

    it("ends a record opened in the middle of a compaction when that compaction's own entry ends it", () => {
      // The history that came with the activity holds the open entries; the end that lands after is newer.
      const open = [...earlier, row("requested", "run-3:local-1", 3), row("running", "run-3:local-1", 4)];
      const { result, rerender } = setup(open);
      act(() => result.current.onCompacting());
      expect(result.current.live).toEqual({ stage: "running" });
      rerender({ messages: [...open, row("completed", "run-3:local-1", 6)], sessionKey: key });
      expect(result.current.live).toBeNull();
    });
  });

  it("names a record from the activity's episode", () => {
    const { result } = setup();
    act(() => result.current.onCompacting("cmp-5"));
    expect(result.current.live).toEqual({ operationId: "cmp-5", stage: "running" });
    // An episode id that is blank names nothing.
    const blank = setup();
    act(() => blank.result.current.onCompacting("  "));
    expect(blank.result.current.live).toEqual({ stage: "running" });
  });

  it("names an unnamed record from the poll's reading, which says which episode is under way", async () => {
    const { result } = setup();
    act(() => result.current.onCompacting());
    expect(result.current.live).toEqual({ stage: "running" });
    (gateway.request as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => ({
      ok: true,
      payload: { sessionActivity: { compacting: true, compactionEpisodeId: "cmp-6" } },
    }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_COMPACTION_POLL_MS + 10);
    });
    expect(result.current.live).toEqual({ operationId: "cmp-6", stage: "running" });
  });

  it("is the chat's only compacting flag: it ends with the record, here by two quiet readings, for a chat no run is in", async () => {
    // A tab that loads during a compaction that no turn is running in (Compact now, idle, end of turn) never hears a run
    // end. The flag has no way to outlast the record, so Stop cannot stay disabled as "Compacting".
    const { result } = setup();
    act(() => result.current.onCompacting());
    expect(result.current.compacting).toBe(true);
    activity.compacting = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_COMPACTION_POLL_MS * 2 + 100);
    });
    expect(result.current.compacting).toBe(false);
    expect(result.current.live).toBeNull();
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
