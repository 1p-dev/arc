import { afterEach, describe, expect, it } from "vitest";
import {
  __testing,
  advanceTeamChatTurnChain,
  endTeamChatTurnChain,
  holdTeamChatTurnChain,
  queueTeamChatChainForNextTurn,
  takeQueuedTeamChatChain,
  teamChatTurnChain,
} from "./team-chat-turn-chain.js";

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
