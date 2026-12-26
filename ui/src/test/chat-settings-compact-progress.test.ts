// What the tab shows of a compaction, folded from a press, the answer to it and the chat's own start and end
// events, in every order they can come (compact-progress.ts). The answers and events are the runtime's:
// `chat.compact` says a request was placed, `chat.compaction.start` says an episode latched, and one
// `chat.compaction.end` per episode says how it ended.

import { describe, expect, it } from "vitest";
import {
  COMPACT_FAILED_TEXT,
  compactFailedText,
  readCompactAnswer,
  readCompactEnd,
  readCompactStart,
  type CompactAnswer,
  type CompactEnd,
} from "@/components/chat-settings/compaction/compact-now";
import {
  IDLE_COMPACT_STATE,
  reduceCompact,
  type CompactAction,
  type CompactState,
} from "@/components/chat-settings/compaction/compact-progress";

const run = (actions: CompactAction[], from: CompactState = IDLE_COMPACT_STATE) => actions.reduce(reduceCompact, from);

const started = (episodeId: string | null, waitingForTurn = false): CompactAnswer => ({ kind: "running", episodeId, waitingForTurn });
const ended = (episodeId: string | null, over: Partial<CompactEnd> = {}): CompactAction => ({
  type: "ended",
  end: { episodeId, completed: true, benign: false, reason: null, ...over },
});

describe("the answer to a press", () => {
  it.each([
    [{ status: "started", episodeId: "ep-1" }, { kind: "running", episodeId: "ep-1", waitingForTurn: false }],
    [{ status: "joined", episodeId: "ep-0" }, { kind: "running", episodeId: "ep-0", waitingForTurn: false }],
    // The service answers an empty id for an in-flight compaction latched without one.
    [{ status: "joined", episodeId: "" }, { kind: "running", episodeId: null, waitingForTurn: false }],
    [{ status: "joined_turn" }, { kind: "running", episodeId: null, waitingForTurn: true }],
    [{ status: "not_compacted", reason: "no_session", benign: true }, { kind: "nothing" }],
  ])("reads %j", (payload, expected) => {
    expect(readCompactAnswer(payload)).toEqual(expected);
  });

  it.each([
    ["not_compacted for another reason", { status: "not_compacted", reason: "provider_failed" }],
    ["compacted, which the runtime never answers first", { status: "compacted", episodeId: "ep-1" }],
    ["a status it does not know", { status: "later" }],
    ["no status", {}],
    ["nothing", undefined],
    ["a string", "started"],
  ])("reads %s as a failure to place the request", (_label, payload) => {
    expect(readCompactAnswer(payload)).toEqual({ kind: "failed" });
  });

  it("reads a started answer that names no episode as running with none known", () => {
    expect(readCompactAnswer({ status: "started" })).toEqual({ kind: "running", episodeId: null, waitingForTurn: false });
    expect(readCompactAnswer({ status: "started", episodeId: "  " })).toMatchObject({ episodeId: null });
  });
});

describe("the chat's own events", () => {
  it("reads an end's episode, whether it completed, whether it was benign and why", () => {
    expect(readCompactEnd({ episodeId: "ep-1", completed: true })).toEqual({
      episodeId: "ep-1",
      completed: true,
      benign: false,
      reason: null,
    });
    expect(readCompactEnd({ episodeId: "ep-1", completed: false, benign: true, reason: "nothing_to_compact" })).toEqual({
      episodeId: "ep-1",
      completed: false,
      benign: true,
      reason: "nothing_to_compact",
    });
    expect(readCompactEnd({ episodeId: "ep-1", completed: false, reason: "provider_failed" })).toMatchObject({
      completed: false,
      benign: false,
    });
  });

  it.each(["nothing to compact", "nothing_to_compact", "no real conversation messages", "no_real_history"])(
    "takes the needless reason %s for benign whether or not the end says so",
    (reason) => {
      expect(readCompactEnd({ episodeId: "ep-1", completed: false, declined: true, reason }).benign).toBe(true);
      expect(readCompactEnd({ episodeId: "ep-1", completed: false, declined: true, benign: true, reason }).benign).toBe(true);
    },
  );

  it("does not take a refusal that is not a needless skip for benign", () => {
    for (const reason of ["base_prompt_exceeds_model_window", "keep_recent_consumed_history", "marker preparation failed"]) {
      expect(readCompactEnd({ episodeId: "ep-1", completed: false, declined: true, reason }).benign, reason).toBe(false);
    }
  });

  it("takes an end as benign only when it says so, and a payload that does not say it failed for completed", () => {
    expect(readCompactEnd({ episodeId: "ep-1", completed: false, reason: "provider_failed" }).benign).toBe(false);
    expect(readCompactEnd({ episodeId: "ep-1", completed: false, benign: true, reason: "no_real_history" }).benign).toBe(true);
    expect(readCompactEnd({ episodeId: "ep-1" }).completed).toBe(true);
    expect(readCompactEnd(undefined)).toEqual({ episodeId: null, completed: true, benign: false, reason: null });
  });

  it("reads the episode a start names, or none", () => {
    expect(readCompactStart({ episodeId: "ep-9" })).toBe("ep-9");
    expect(readCompactStart({})).toBeNull();
    expect(readCompactStart(undefined)).toBeNull();
  });
});

describe("what a compaction that failed says", () => {
  it("keeps the reason the end gave, for a press's own compaction", () => {
    const base: CompactAction[] = [{ type: "press" }, { type: "answer", answer: started("ep-1") }];
    expect(run([...base, ended("ep-1", { completed: false, reason: "keep_recent_consumed_history" })])).toMatchObject({
      notice: "failed",
      noticeReason: "keep_recent_consumed_history",
    });
    // A compaction that made nothing keeps no reason.
    expect(run([...base, ended("ep-1", { completed: false, benign: true, reason: "no_real_history" })])).toMatchObject({
      notice: "nothing",
      noticeReason: null,
    });
  });

  it.each([
    ["a provider error", "401 Unauthorized from the provider"],
    ["a failure", "failed"],
    ["a cancellation", "cancelled"],
    ["an interruption", "interrupted"],
    ["no outcome", "ended_without_outcome"],
    ["an invalid checkpoint", "checkpoint invalid: summary was empty"],
    ["a refusal that can pass on a retry", "forced cut not atomic: tool result split"],
    ["a refusal that can pass on a retry", "marker preparation failed"],
    ["a refusal that can pass on a retry", "missing active operation id"],
    ["a reason only idle or the trigger give", "route_unavailable"],
    ["a reason it does not know", "something_new"],
    ["a name every object has", "constructor"],
    ["no reason", null],
  ])("says to try again for %s", (_label, reason) => {
    expect(compactFailedText(reason)).toBe(COMPACT_FAILED_TEXT);
  });

  it.each([
    ["base_prompt_exceeds_model_window", /fixed part of the prompt.*larger than its context window.*Start a new chat or pick a model with a bigger window/],
    ["newest_turn_exceeds_model_window", /too large to keep whole.*Start a new chat, or remove the large attachment or pasted text/],
    ["keep_recent_consumed_history", /nothing older is left to compact/],
    ["summary_request_overflow", /request to summarise.*does not fit the model that does the compacting/],
    ["no compaction model resolved", /no compaction model is connected/],
    ["no API key for the compaction model", /no API key connected/],
    ["account_pools_unreadable", /account pools can't be read.*choose its pools again under Account pools and save/],
  ])("words the refusal %s, which no retry changes, and never shows the reason", (reason, wording) => {
    const text = compactFailedText(reason);
    expect(text).toMatch(wording);
    expect(text).not.toBe(COMPACT_FAILED_TEXT);
    expect(text).not.toMatch(/try again in a moment/i);
    expect(text).not.toContain(reason);
  });
});

describe("a press", () => {
  it("asks, then shows the compaction until its own end, which counts and leaves nothing to say when it completed", () => {
    const asking = run([{ type: "press" }]);
    expect(asking).toMatchObject({ phase: "asking", pressed: true, notice: null });

    const running = reduceCompact(asking, { type: "answer", answer: started("ep-1") });
    expect(running).toMatchObject({ phase: "running", episodeId: "ep-1", pressed: true });

    const done = reduceCompact(running, ended("ep-1"));
    expect(done).toMatchObject({ phase: "idle", episodeId: null, notice: null, ended: 1 });
  });

  it("takes no second press while one shows", () => {
    const running = run([{ type: "press" }, { type: "answer", answer: started("ep-1") }]);
    expect(reduceCompact(running, { type: "press" })).toBe(running);
    const asking = run([{ type: "press" }]);
    expect(reduceCompact(asking, { type: "press" })).toBe(asking);
  });

  it("says what a compaction that made nothing was, from its end", () => {
    const base: CompactAction[] = [{ type: "press" }, { type: "answer", answer: started("ep-1") }];
    expect(run([...base, ended("ep-1", { completed: false, benign: true })]).notice).toBe("nothing");
    expect(run([...base, ended("ep-1", { completed: false })]).notice).toBe("failed");
    expect(run([...base, ended("ep-1", { completed: true })]).notice).toBeNull();
  });

  it("ends at once, with nothing to say, for a request that was not placed because there is no transcript", () => {
    const state = run([{ type: "press" }, { type: "answer", answer: { kind: "nothing" } }]);
    expect(state).toMatchObject({ phase: "idle", notice: "nothing", ended: 0 });
  });

  it("ends at once, and says so, for a request that could not be placed", () => {
    const state = run([{ type: "press" }, { type: "answer", answer: { kind: "failed" } }]);
    expect(state).toMatchObject({ phase: "idle", notice: "failed", ended: 0 });
  });

  it("ignores an answer that comes when nothing is waiting for one", () => {
    expect(reduceCompact(IDLE_COMPACT_STATE, { type: "answer", answer: started("ep-1") })).toBe(IDLE_COMPACT_STATE);
  });
});

describe("an end for another compaction", () => {
  it("is ignored while the compaction on screen has an episode", () => {
    const running = run([{ type: "press" }, { type: "answer", answer: started("ep-2") }]);
    expect(reduceCompact(running, ended("ep-1"))).toBe(running);
    expect(reduceCompact(running, ended("ep-2")).phase).toBe("idle");
  });

  it("is held while the press waits for its answer, and ignored once the answer names another episode", () => {
    const waiting = run([{ type: "press" }, ended("ep-0")]);
    expect(waiting.phase).toBe("asking");
    expect(waiting.heldEnds).toHaveLength(1);

    const running = reduceCompact(waiting, { type: "answer", answer: started("ep-1") });
    expect(running).toMatchObject({ phase: "running", episodeId: "ep-1", heldEnds: [] });
    expect(reduceCompact(running, ended("ep-1")).phase).toBe("idle");
  });

  it("ends the compaction when the end held while the press waited is the answer's own episode, and says how it ended", () => {
    const state = run([
      { type: "press" },
      ended("ep-0"),
      ended("ep-1", { completed: false, benign: true }),
      { type: "answer", answer: started("ep-1") },
    ]);
    expect(state).toMatchObject({ phase: "idle", notice: "nothing", ended: 1, heldEnds: [] });
  });

  it("keeps only the last few ends it holds", () => {
    const state = run([{ type: "press" }, ...Array.from({ length: 12 }, (_, index) => ended(`ep-${index}`))]);
    expect(state.heldEnds).toHaveLength(8);
    expect(state.heldEnds.at(-1)?.episodeId).toBe("ep-11");
  });

  it("is ignored when nothing is under way", () => {
    expect(reduceCompact(IDLE_COMPACT_STATE, ended("ep-1"))).toBe(IDLE_COMPACT_STATE);
  });
});

describe("a compaction that waits for a running turn", () => {
  const waiting = run([{ type: "press" }, { type: "answer", answer: started(null, true) }]);

  it("waits, and no end ends it before it has begun", () => {
    expect(waiting).toMatchObject({ phase: "waiting_for_turn", episodeId: null, pressed: true });
    expect(reduceCompact(waiting, ended("ep-earlier"))).toBe(waiting);
  });

  it("is running from the start event, which names its episode, and is still the press's", () => {
    const running = reduceCompact(waiting, { type: "started", episodeId: "ep-5" });
    expect(running).toMatchObject({ phase: "running", episodeId: "ep-5", pressed: true });
    expect(reduceCompact(running, ended("ep-5", { completed: false })).notice).toBe("failed");
  });

  it("is over, for the backstop, only once the turn is over and two readings in a row find nothing compacting", () => {
    expect(reduceCompact(waiting, { type: "activity", compacting: false, turnRunning: true })).toBe(waiting);
    const quiet = { type: "activity", compacting: false, turnRunning: false } as const;
    const once = reduceCompact(waiting, quiet);
    expect(once).toMatchObject({ phase: "waiting_for_turn", quiet: 1 });
    expect(reduceCompact(once, quiet)).toMatchObject({ phase: "idle", notice: null, ended: 1, quiet: 0 });
  });

  it("starts its count of quiet readings again when the turn is seen running, or something compacting", () => {
    const quiet = { type: "activity", compacting: false, turnRunning: false } as const;
    const once = reduceCompact(waiting, quiet);
    expect(reduceCompact(once, { type: "activity", compacting: false, turnRunning: true })).toMatchObject({ quiet: 0 });
    expect(reduceCompact(once, { type: "activity", compacting: true, turnRunning: false })).toMatchObject({ quiet: 0 });
  });

  it("is still waiting when its start comes after a quiet reading, and then runs", () => {
    const quiet = { type: "activity", compacting: false, turnRunning: false } as const;
    const once = reduceCompact(waiting, quiet);
    expect(reduceCompact(once, { type: "started", episodeId: "ep-6" })).toMatchObject({
      phase: "running",
      episodeId: "ep-6",
      pressed: true,
      quiet: 0,
    });
  });
});

describe("a compaction the press did not start", () => {
  it("is running from its start event, and says nothing of how it ended", () => {
    const running = reduceCompact(IDLE_COMPACT_STATE, { type: "started", episodeId: "ep-9" });
    expect(running).toMatchObject({ phase: "running", episodeId: "ep-9", pressed: false });
    expect(reduceCompact(running, ended("ep-8"))).toBe(running);
    const done = reduceCompact(running, ended("ep-9", { completed: false }));
    expect(done).toMatchObject({ phase: "idle", notice: null, ended: 1 });
  });

  it("is running from a start that names no episode, and any end ends it", () => {
    const running = reduceCompact(IDLE_COMPACT_STATE, { type: "started", episodeId: null });
    expect(reduceCompact(running, ended("ep-3")).phase).toBe("idle");
  });

  it("is told by the start event while the press waits for its answer: the answer is what names the press's own", () => {
    // The runtime publishes a request's start as it latches, before it answers, so this is the usual order.
    const asking = run([{ type: "press" }]);
    const told = reduceCompact(asking, { type: "started", episodeId: "ep-1" });
    expect(told).toMatchObject({ phase: "asking", episodeId: null, heldStarts: ["ep-1"] });
    expect(reduceCompact(told, { type: "answer", answer: started("ep-1") })).toMatchObject({
      phase: "running",
      episodeId: "ep-1",
      heldStarts: [],
    });
  });

  it("takes the start that came while a press that joined a running turn waited, since the answer names no episode", () => {
    // The turn's compaction began before the answer arrived. Its episode is one `chat.compact` never gave.
    const asking = run([{ type: "press" }, { type: "started", episodeId: "cmp-seam-1" }]);
    const running = reduceCompact(asking, { type: "answer", answer: started(null, true) });
    expect(running).toMatchObject({ phase: "running", episodeId: "cmp-seam-1", pressed: true, heldStarts: [] });

    // Its end ends it, and is said because the press asked for it.
    const done = reduceCompact(running, ended("cmp-seam-1", { completed: false, benign: true }));
    expect(done).toMatchObject({ phase: "idle", notice: "nothing", ended: 1 });
  });

  it("does not take a start whose end came too, while the press waited, for the compaction a joined turn will make", () => {
    // A compaction that began and ended before the answer arrived is an earlier one: it may have been another's, and
    // the press still waits for the turn's.
    const asking = run([
      { type: "press" },
      { type: "started", episodeId: "cmp-earlier" },
      ended("cmp-earlier", { completed: true }),
    ]);
    const state = reduceCompact(asking, { type: "answer", answer: started(null, true) });
    expect(state).toMatchObject({ phase: "waiting_for_turn", episodeId: null, heldStarts: [], heldEnds: [], pressed: true });
  });

  it("takes the last start that has no end held with it, for a press that joined a running turn", () => {
    const asking = run([
      { type: "press" },
      { type: "started", episodeId: "cmp-earlier" },
      ended("cmp-earlier", { completed: true }),
      { type: "started", episodeId: "cmp-seam-1" },
    ]);
    expect(reduceCompact(asking, { type: "answer", answer: started(null, true) })).toMatchObject({
      phase: "running",
      episodeId: "cmp-seam-1",
      pressed: true,
    });
  });

  it("keeps waiting for a turn when only an earlier compaction's end came while the press waited", () => {
    const asking = run([{ type: "press" }, ended("cmp-earlier")]);
    expect(reduceCompact(asking, { type: "answer", answer: started(null, true) })).toMatchObject({
      phase: "waiting_for_turn",
      episodeId: null,
    });
  });

  it("is already under way when the tab opens, and then any end ends it", () => {
    const state = reduceCompact(IDLE_COMPACT_STATE, { type: "under_way" });
    expect(state).toMatchObject({ phase: "running", episodeId: null, pressed: false });
    expect(reduceCompact(state, ended("ep-7")).phase).toBe("idle");
    // A start that names it afterwards gives it an episode.
    expect(reduceCompact(state, { type: "started", episodeId: "ep-7" })).toMatchObject({ episodeId: "ep-7" });
  });

  it("is replaced by a new compaction's start when the end of the one on screen was missed, which the press did not ask for", () => {
    const running = reduceCompact(IDLE_COMPACT_STATE, { type: "started", episodeId: "ep-1" });
    const next = reduceCompact(running, { type: "started", episodeId: "ep-2" });
    expect(next).toMatchObject({ phase: "running", episodeId: "ep-2", pressed: false });
  });

  it("does not take a pressed compaction's place when another's start comes, so its own end is still said", () => {
    // A compaction that ended just before the press can announce late: its start and end arrive after the answer.
    const running = run([{ type: "press" }, { type: "answer", answer: started("ep-2") }]);
    const late = reduceCompact(running, { type: "started", episodeId: "ep-1" });
    expect(late).toBe(running);
    expect(reduceCompact(late, ended("ep-1"))).toBe(running);

    const done = reduceCompact(late, ended("ep-2", { completed: false, reason: "provider_failed" }));
    expect(done).toMatchObject({ phase: "idle", notice: "failed", noticeReason: "provider_failed", ended: 1 });
  });

  it("names a pressed compaction's episode from a start when the answer named none (a joined one)", () => {
    const running = run([{ type: "press" }, { type: "answer", answer: started(null) }]);
    expect(reduceCompact(running, { type: "started", episodeId: "ep-7" })).toMatchObject({
      episodeId: "ep-7",
      pressed: true,
    });
  });

  it("does not move for the same compaction's start again", () => {
    const running = run([{ type: "press" }, { type: "answer", answer: started("ep-1") }]);
    expect(reduceCompact(running, { type: "started", episodeId: "ep-1" })).toBe(running);
    expect(reduceCompact(running, { type: "started", episodeId: null })).toBe(running);
  });
});

describe("the backstop's reading of the chat's activity", () => {
  const quiet = { type: "activity", compacting: false, turnRunning: false } as const;

  it("leaves a compaction that is still under way, and ends one the chat says is over twice in a row, with nothing to say", () => {
    const running = run([{ type: "press" }, { type: "answer", answer: started("ep-1") }]);
    expect(reduceCompact(running, { type: "activity", compacting: true, turnRunning: true })).toBe(running);
    const once = reduceCompact(running, quiet);
    expect(once).toMatchObject({ phase: "running", episodeId: "ep-1", pressed: true, quiet: 1 });
    expect(reduceCompact(once, quiet)).toMatchObject({ phase: "idle", notice: null, ended: 1, quiet: 0 });
  });

  it("does not end a compaction on a quiet reading that comes just before its end event, which then says how it ended", () => {
    // The chat clears its compacting flag before the end is published, and the end can wait for the event poll.
    const running = run([{ type: "press" }, { type: "answer", answer: started("ep-1") }]);
    const gap = reduceCompact(running, quiet);
    const done = reduceCompact(gap, ended("ep-1", { completed: false, benign: true }));
    expect(done).toMatchObject({ phase: "idle", notice: "nothing", ended: 1 });
  });

  it("starts the count of quiet readings again whenever a compaction is seen", () => {
    const running = run([{ type: "press" }, { type: "answer", answer: started("ep-1") }]);
    const once = reduceCompact(running, quiet);
    const seen = reduceCompact(once, { type: "activity", compacting: true, turnRunning: false });
    expect(seen).toMatchObject({ phase: "running", quiet: 0 });
    expect(reduceCompact(seen, quiet)).toMatchObject({ phase: "running", quiet: 1 });
  });

  it("does nothing when nothing is under way or the press is waiting for its answer", () => {
    expect(reduceCompact(IDLE_COMPACT_STATE, { type: "activity", compacting: false, turnRunning: false })).toBe(
      IDLE_COMPACT_STATE,
    );
    const asking = run([{ type: "press" }]);
    expect(reduceCompact(asking, { type: "activity", compacting: false, turnRunning: false })).toBe(asking);
  });
});
