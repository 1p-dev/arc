import { afterEach, describe, expect, it } from "vitest";
import {
  __testing,
  advanceTeamChatTurnChain,
  endTeamChatTurnChain,
  harnessReportChain,
  holdTeamChatTurnChain,
  isTeamChatPairLimitReached,
  isTeamChatStartLimitReached,
  pairLoopLimitError,
  queueTeamChatChainForNextTurn,
  recordTeamChatPairSend,
  recordTeamChatStart,
  startLoopLimitError,
  takeQueuedTeamChatChain,
  TEAM_CHAT_QUIET_RESET_MS,
  teamChatTurnChain,
} from "./team-chat-turn-chain.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "./team-chat.js";

const KEY = "agent:claude:acp:one";

afterEach(() => __testing.reset());

describe("the chain a session's running turn answers", () => {
  it("is the turn's own when nothing reached it since, and none for a turn no message started", () => {
    expect(teamChatTurnChain(KEY)).toBeUndefined();
    expect(teamChatTurnChain(KEY, { id: "a", hop: 3 })).toEqual({ id: "a", hop: 3 });
  });

  it("moves to the furthest message the turn read, never back", () => {
    advanceTeamChatTurnChain(KEY, { id: "a", hop: 9 });
    advanceTeamChatTurnChain(KEY, { id: "a", hop: 4 });

    expect(teamChatTurnChain(KEY, { id: "a", hop: 2 })).toEqual({ id: "a", hop: 9 });
    // The turn's own chain wins when it is the further one.
    expect(teamChatTurnChain(KEY, { id: "a", hop: 12 })).toEqual({ id: "a", hop: 12 });
  });

  it("is read by key whatever its case or spaces, as session keys are", () => {
    advanceTeamChatTurnChain(` ${KEY.toUpperCase()} `, { id: "a", hop: 5 });

    expect(teamChatTurnChain(KEY)).toEqual({ id: "a", hop: 5 });
  });

  it("a held turn's release forgets only its own, so a newer turn that cut it short keeps its chain", () => {
    const releaseFirst = holdTeamChatTurnChain(KEY, { id: "a", hop: 3 });
    const releaseSecond = holdTeamChatTurnChain(KEY, { id: "b", hop: 7 });

    releaseFirst();
    expect(teamChatTurnChain(KEY)).toEqual({ id: "b", hop: 7 });

    releaseSecond();
    expect(teamChatTurnChain(KEY)).toBeUndefined();
  });

  it("a turn the operator started holds none, even after a teammate's turn on the same session", () => {
    holdTeamChatTurnChain(KEY, { id: "a", hop: 40 });
    holdTeamChatTurnChain(KEY, undefined);

    expect(teamChatTurnChain(KEY)).toBeUndefined();
  });

  it("is forgotten when the session's turn ends", () => {
    advanceTeamChatTurnChain(KEY, { id: "a", hop: 5 });
    endTeamChatTurnChain(KEY);

    expect(teamChatTurnChain(KEY)).toBeUndefined();
  });
});

describe("a chain queued for a session's next turn (a harness's start, its start relay's wake)", () => {
  it("is taken once by the turn that starts next, the further of what was queued", () => {
    queueTeamChatChainForNextTurn(KEY, { id: "a", hop: 4 }, 1_000);
    queueTeamChatChainForNextTurn(KEY, { id: "a", hop: 6 }, 2_000);
    expect(takeQueuedTeamChatChain(KEY, 3_000)).toEqual({ id: "a", hop: 6 });
    expect(takeQueuedTeamChatChain(KEY, 3_000)).toBeUndefined();
  });

  it("reaches the turn running now too, since the message may join it", () => {
    const release = holdTeamChatTurnChain(KEY, { id: "a", hop: 2 });
    queueTeamChatChainForNextTurn(KEY, { id: "a", hop: 5 });
    expect(teamChatTurnChain(KEY)).toEqual({ id: "a", hop: 5 });
    release();
  });

  it("is forgotten when no turn took it within half an hour", () => {
    queueTeamChatChainForNextTurn(KEY, { id: "a", hop: 4 }, 0);
    expect(takeQueuedTeamChatChain(KEY, 31 * 60_000)).toBeUndefined();
  });
});

describe("local per-pair and per-starter loop limits with 30-minute quiet reset", () => {
  const A = "agent:main:main";
  const B = "agent:worker:subagent:one";
  const C = "agent:worker:subagent:two";

  it("counts a pair in either direction regardless of case and spaces, stopping at 500 while other pairs go on", () => {
    let now = 1_000_000;
    for (let i = 1; i <= TEAM_CHAT_MAX_CAUSAL_HOPS; i++) {
      const count =
        i % 2 === 1 ? recordTeamChatPairSend(` ${A.toUpperCase()} `, B, now) : recordTeamChatPairSend(B, A, now);
      expect(count).toBe(i);
      now += 1_000;
    }

    expect(isTeamChatPairLimitReached(A, B, now)).toBe(true);
    expect(isTeamChatPairLimitReached(B.toUpperCase(), A.toUpperCase(), now)).toBe(true);
    expect(isTeamChatPairLimitReached(A, C, now)).toBe(false);
    expect(recordTeamChatPairSend(A, C, now)).toBe(1);
    const pairError = pairLoopLimitError();
    expect(pairError).toContain("these two sessions");
    expect(pairError).not.toContain(A);
    expect(pairError).not.toContain(B);
    expect(pairError).toContain("30 minutes");
    expect(pairError).toContain("other sessions");
  });

  it("keeps the count across 29 quiet minutes, resets at 31, and a refused check does not lengthen the pause", () => {
    const startAt = 10_000_000;
    for (let i = 0; i < TEAM_CHAT_MAX_CAUSAL_HOPS; i++) {
      recordTeamChatPairSend(A, B, startAt);
    }

    // Refused check at 20 minutes must not advance the stored timestamp.
    expect(isTeamChatPairLimitReached(A, B, startAt + 20 * 60_000)).toBe(true);
    // Still blocked at 29 minutes and at exactly 30 minutes after the last accepted send.
    expect(isTeamChatPairLimitReached(A, B, startAt + 29 * 60_000)).toBe(true);
    expect(isTeamChatPairLimitReached(A, B, startAt + TEAM_CHAT_QUIET_RESET_MS)).toBe(true);
    // More than 30 quiet minutes after the last accepted send (only 11 minutes after the refused check): begins at 1.
    expect(isTeamChatPairLimitReached(A, B, startAt + 31 * 60_000)).toBe(false);
    expect(recordTeamChatPairSend(A, B, startAt + 31 * 60_000)).toBe(1);
  });

  it("counts starts per starter, copies the count to each child, and resets after 30 quiet minutes", () => {
    const t0 = 5_000_000;
    let starter = A;
    for (let i = 1; i <= TEAM_CHAT_MAX_CAUSAL_HOPS; i++) {
      const child = `agent:worker:subagent:chain-${i}`;
      expect(isTeamChatStartLimitReached(starter, t0 + i)).toBe(false);
      expect(recordTeamChatStart(starter, child, t0 + i)).toBe(i);
      expect(__testing.startCount(child, t0 + i)).toBe(i);
      expect(__testing.pairCount(starter, child, t0 + i)).toBe(1);
      starter = child;
    }

    const lastChild = `agent:worker:subagent:chain-${TEAM_CHAT_MAX_CAUSAL_HOPS}`;
    expect(isTeamChatStartLimitReached(lastChild, t0 + 29 * 60_000)).toBe(true);
    const afterQuiet = t0 + TEAM_CHAT_MAX_CAUSAL_HOPS + 31 * 60_000;
    expect(isTeamChatStartLimitReached(lastChild, afterQuiet)).toBe(false);
    expect(recordTeamChatStart(lastChild, "agent:worker:subagent:after-quiet", afterQuiet)).toBe(1);
    const startError = startLoopLimitError();
    expect(startError).toContain("this session");
    expect(startError).not.toContain(A);
    expect(startError).toContain("30 minutes");
    expect(startError).toContain("existing sessions");
  });

  it("shares both maps through globalThis symbols across module loads and prunes stale entries", () => {
    const globalStore = globalThis as Record<PropertyKey, unknown>;
    const sharedPairs = globalStore[Symbol.for("player-one.team-chat-pair-limit")] as Map<string, unknown>;
    const sharedStarts = globalStore[Symbol.for("player-one.team-chat-start-limit")] as Map<string, unknown>;

    recordTeamChatStart(A, B, 1_000);
    expect(sharedPairs).toBeInstanceOf(Map);
    expect(sharedStarts).toBeInstanceOf(Map);
    expect(sharedPairs.size).toBe(1);
    expect(sharedStarts.size).toBe(2);

    // Fill past the prune threshold with entries at t=1_000, then write after 31 minutes: stale entries are swept.
    for (let i = 0; i < 1_050; i++) {
      recordTeamChatPairSend(A, `agent:worker:subagent:stale-${i}`, 1_000);
    }
    expect(__testing.pairMapSize()).toBeGreaterThan(1_024);
    recordTeamChatPairSend(A, C, 1_000 + 31 * 60_000);
    expect(__testing.pairMapSize()).toBe(1);
  });

  it("checks the local pair limit in harnessReportChain when a target session is given", () => {
    const now = 2_000_000;
    const release = holdTeamChatTurnChain(B, { id: "c1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS + 50 });
    // Even if chain.hop passed 500 on unrelated traffic, a fresh pair still gets a report chain.
    expect(harnessReportChain(B, A, now)).toEqual({ id: "c1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS + 51 });
    for (let i = 0; i < TEAM_CHAT_MAX_CAUSAL_HOPS; i++) {
      recordTeamChatPairSend(B, A, now);
    }
    expect(harnessReportChain(B, A, now)).toBeUndefined();
    expect(harnessReportChain(B, C, now)).toEqual({ id: "c1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS + 51 });
    release();
  });

  it("fails closed when a session key is missing or blank instead of treating it as no limit", () => {
    expect(isTeamChatPairLimitReached("", A)).toBe(true);
    expect(isTeamChatPairLimitReached(A, "   ")).toBe(true);
    expect(recordTeamChatPairSend("", A)).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS);
    expect(isTeamChatStartLimitReached("")).toBe(true);
    expect(isTeamChatStartLimitReached("   ")).toBe(true);
    expect(recordTeamChatStart(" ", B)).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS);
    expect(harnessReportChain("", A)).toBeUndefined();
    expect(harnessReportChain(A, "")).toBeUndefined();
    expect(__testing.pairMapSize()).toBe(0);
    expect(__testing.startMapSize()).toBe(0);
  });
});
