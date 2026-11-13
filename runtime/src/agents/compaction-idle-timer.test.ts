import { describe, expect, it } from "vitest";
import {
  type IdleCheckFacts,
  idleCheckFromOutcome,
  idleCheckLeadMs,
  idleCompactionRequest,
  judgeIdleCheck,
  planIdleCheck,
  staggerDueIdleChecks,
} from "./compaction-idle-timer.js";
import { compactionThresholdTokens } from "./compaction-threshold.js";
import type { SessionLastTurn } from "./pi-embedded-runner/run/session-last-turn.js";

/**
 * The idle timer's decisions, on values with the clock handed in
 * (private-repo/1p/plans/session-compaction-strategies/sections/06-idle.md#the-timer,
 * sections/09-testing.md#what-the-tests-hold).
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const STARTED_AT = 1_800_000_000_000;

/** A chat on a one-hour route, 200,000-token window, measured base of 20,000: its threshold at 40% is 92,000. */
function facts(over: Partial<IdleCheckFacts> = {}): IdleCheckFacts {
  return {
    applies: true,
    cacheLifetime: HOUR_MS,
    thresholdTokens: compactionThresholdTokens({ percent: 40, contextWindowTokens: 200_000, basePromptTokens: 20_000 }), // secret-scan-ok -- token count
    lastRequest: { startedAt: STARTED_AT, promptTokens: 150_000 }, // secret-scan-ok -- token count
    ...over,
  };
}

describe("when the idle check fires", () => {
  it("is a tenth of the lifetime before the cache's end, and never less than two minutes before it", () => {
    expect(idleCheckLeadMs(HOUR_MS)).toBe(6 * MINUTE_MS);
    expect(idleCheckLeadMs(30 * MINUTE_MS)).toBe(3 * MINUTE_MS);
    expect(idleCheckLeadMs(2 * HOUR_MS)).toBe(12 * MINUTE_MS);
    expect(idleCheckLeadMs(10 * MINUTE_MS)).toBe(2 * MINUTE_MS);
  });

  it("fires 54 minutes after the last request started on a one-hour route, 27 on a thirty-minute one", () => {
    expect(planIdleCheck(facts(), STARTED_AT + 1_000)).toEqual({
      arm: true,
      at: STARTED_AT + 54 * MINUTE_MS,
      lastRequestStartedAt: STARTED_AT,
      coldAt: STARTED_AT + 57 * MINUTE_MS,
    });
    expect(planIdleCheck(facts({ cacheLifetime: 30 * MINUTE_MS }), STARTED_AT + 1_000)).toMatchObject({
      arm: true,
      at: STARTED_AT + 27 * MINUTE_MS,
    });
    expect(planIdleCheck(facts({ cacheLifetime: 2 * HOUR_MS }), STARTED_AT + 1_000)).toMatchObject({
      at: STARTED_AT + 108 * MINUTE_MS,
    });
  });
});

describe("arming the idle check", () => {
  it("arms only at or over the threshold the trigger's helper gives with the session's base", () => {
    // 20,000 + 40% of 180,000.
    expect(facts().thresholdTokens).toBe(92_000);
    const at = STARTED_AT + 1_000;
    expect(planIdleCheck(facts({ lastRequest: { startedAt: STARTED_AT, promptTokens: 91_999 } }), at)).toEqual({
      // secret-scan-ok -- token count
      arm: false,
      reason: "under_threshold",
    });
    expect(planIdleCheck(facts({ lastRequest: { startedAt: STARTED_AT, promptTokens: 92_000 } }), at)).toMatchObject({
      // secret-scan-ok -- token count
      arm: true,
    });
    // The same conversation over a larger base is under it: the percentage counts the room above the base.
    const largerBase = compactionThresholdTokens({
      percent: 40,
      contextWindowTokens: 200_000,
      basePromptTokens: 80_000,
    }); // secret-scan-ok -- token count
    expect(largerBase).toBe(128_000);
    expect(
      planIdleCheck(
        facts({ thresholdTokens: largerBase, lastRequest: { startedAt: STARTED_AT, promptTokens: 110_000 } }), // secret-scan-ok -- token count
        at,
      ),
    ).toEqual({ arm: false, reason: "under_threshold" });
  });

  it("arms nothing where idle does not apply, giving the read's reason", () => {
    for (const reason of ["chat_kind", "off", "cache_too_short", "server_compaction", "memory_session"] as const) {
      expect(planIdleCheck(facts({ applies: false, reason }), STARTED_AT)).toEqual({ arm: false, reason });
    }
  });

  it("arms nothing with no measured request on the row", () => {
    expect(planIdleCheck(facts({ lastRequest: undefined }), STARTED_AT)).toEqual({
      arm: false,
      reason: "no_last_request",
    });
  });

  it("after a restart fires at once when the time has passed and the cut still counts on the cache", () => {
    const restartedAt = STARTED_AT + 55 * MINUTE_MS;
    expect(planIdleCheck(facts(), restartedAt)).toEqual({
      arm: true,
      at: restartedAt,
      lastRequestStartedAt: STARTED_AT,
      coldAt: STARTED_AT + 57 * MINUTE_MS,
    });
  });

  it("after a restart arms nothing once the cache has gone cold: the cut's own age, 57 minutes on an hour", () => {
    expect(planIdleCheck(facts(), STARTED_AT + 57 * MINUTE_MS - 1)).toMatchObject({ arm: true });
    expect(planIdleCheck(facts(), STARTED_AT + 57 * MINUTE_MS)).toEqual({ arm: false, reason: "cache_cold" });
    expect(planIdleCheck(facts(), STARTED_AT + 3 * HOUR_MS)).toEqual({ arm: false, reason: "cache_cold" });
  });
});

describe("the checks that fell due while the gateway was down", () => {
  const now = STARTED_AT + 55 * MINUTE_MS;
  const due = (id: string, coldInMs: number) => ({ id, coldAt: now + coldInMs });

  it("start three at a time, twenty seconds apart, the one going cold soonest first", () => {
    const checks = ["a", "b", "c", "d", "e", "f", "g"].map((id, index) => due(id, 3 * MINUTE_MS - index * 1_000));
    const slots = staggerDueIdleChecks(checks, now);
    expect(slots.map((slot) => [slot.check.id, "at" in slot ? slot.at - now : "cold"])).toEqual([
      ["g", 0],
      ["f", 0],
      ["e", 0],
      ["d", 20_000],
      ["c", 20_000],
      ["b", 20_000],
      ["a", 40_000],
    ]);
  });

  it("drop one whose turn would come too late to find its cache warm, and give its place to the next", () => {
    const slots = staggerDueIdleChecks(
      [
        due("a", 10_000),
        due("b", 45_000),
        due("c", 45_000),
        due("d", 45_000),
        due("e", 45_000),
        due("f", 2 * MINUTE_MS),
      ],
      now,
    );
    expect(slots.map((slot) => [slot.check.id, "at" in slot ? slot.at - now : "cold"])).toEqual([
      // Cold ten seconds from now, inside the thirty a check needs to reach its cut.
      ["a", "cold"],
      ["b", 0],
      ["c", 0],
      ["d", 0],
      // Its turn would come at twenty seconds, ten before its cache goes cold.
      ["e", "cold"],
      ["f", 20_000],
    ]);
  });
});

describe("the check when it fires", () => {
  const due = STARTED_AT + 54 * MINUTE_MS;

  it("compacts a session still over its threshold, on the request it was armed for, compacted by nothing since", () => {
    expect(judgeIdleCheck({ now: due, armedFor: STARTED_AT, facts: facts(), compactedSince: false })).toEqual({
      compact: true,
    });
  });

  it("skips when the transcript holds a compaction made since that request, since none moves the stored request", () => {
    expect(judgeIdleCheck({ now: due, armedFor: STARTED_AT, facts: facts(), compactedSince: true })).toEqual({
      compact: false,
      reason: "compacted_since",
    });
    expect(judgeIdleCheck({ now: due, armedFor: STARTED_AT, facts: facts(), compactedSince: "unknown" })).toEqual({
      compact: false,
      reason: "transcript_unread",
    });
  });

  it("skips when the row's last request is not the one it was armed for, or is gone", () => {
    const newer = facts({ lastRequest: { startedAt: STARTED_AT + 10 * MINUTE_MS, promptTokens: 150_000 } }); // secret-scan-ok -- token count
    expect(judgeIdleCheck({ now: due, armedFor: STARTED_AT, facts: newer, compactedSince: false })).toEqual({
      compact: false,
      reason: "request_changed",
    });
    expect(
      judgeIdleCheck({
        now: due,
        armedFor: STARTED_AT,
        facts: facts({ lastRequest: undefined }),
        compactedSince: false,
      }),
    ).toEqual({ compact: false, reason: "no_last_request" });
  });

  it("skips when idle was turned off, the threshold raised or the cache went cold while it waited", () => {
    const judge = (over: Partial<IdleCheckFacts>, now = due) =>
      judgeIdleCheck({ now, armedFor: STARTED_AT, facts: facts(over), compactedSince: false });
    expect(judge({ applies: false, reason: "off" })).toEqual({ compact: false, reason: "off" });
    expect(judge({ thresholdTokens: 190_000 })).toEqual({ compact: false, reason: "under_threshold" }); // secret-scan-ok -- token count
    expect(judge({}, STARTED_AT + 58 * MINUTE_MS)).toEqual({ compact: false, reason: "cache_cold" });
  });
});

describe("the compaction idle asks for", () => {
  const turn = { sessionId: "s-1", sessionFile: "/sessions/s-1.jsonl", workspaceDir: "/w" } as SessionLastTurn;

  it("is on the last reply's model and account and no other, joins no turn, and repeats the stored turn", () => {
    expect(
      idleCompactionRequest({
        sessionKey: "agent:main:main",
        sessionId: "s-1",
        turn,
        request: { provider: "anthropic", model: "claude-old", authProfileId: "anthropic:work" },
      }),
    ).toEqual({
      sessionKey: "agent:main:main",
      sessionId: "s-1",
      source: "auto",
      autoCause: "idle",
      turn,
      route: { provider: "anthropic", model: "claude-old", authProfileId: "anthropic:work" },
      onlyRoute: true,
      joinRunningTurn: false,
    });
  });

  it("names no account when the request went out on none", () => {
    expect(
      idleCompactionRequest({ sessionKey: "k", sessionId: "s-1", turn, request: { provider: "groq", model: "m" } })
        .route,
    ).toEqual({ provider: "groq", model: "m" });
  });

  it("keeps what the compaction service answered as the last check", () => {
    expect(idleCheckFromOutcome({ status: "compacted", episodeId: "cmp-1", by: "cache_call" }, 5)).toEqual({
      at: 5,
      outcome: "compacted",
    });
    expect(idleCheckFromOutcome({ status: "not_compacted", reason: "turn_under_way" }, 5)).toEqual({
      at: 5,
      outcome: "skipped",
      reason: "turn_under_way",
    });
    expect(idleCheckFromOutcome({ status: "joined", episodeId: "cmp-2" }, 5)).toEqual({
      at: 5,
      outcome: "skipped",
      reason: "compaction_under_way",
    });
    expect(
      idleCheckFromOutcome({ status: "not_compacted", episodeId: "cmp-3", reason: "route_unavailable" }, 5),
    ).toMatchObject({ outcome: "skipped", reason: "route_unavailable" });
  });
});
