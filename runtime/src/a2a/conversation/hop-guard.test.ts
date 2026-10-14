import { describe, expect, it } from "vitest";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import {
  A2A_PLAYER_ONE_METADATA_KEY,
  A2A_PLAYER_ONE_WIRE_VERSION,
  readPlayerOneWireEnvelope,
  writePlayerOneWireEnvelope,
} from "../wire/envelope.js";
import { A2A_MAX_CAUSAL_HOPS, a2aHopsRemaining, advanceA2aHopChain, readA2aHopChain } from "./hop-guard.js";

/**
 * The bound on a conversation that spans two instances.
 *
 * The case that BITES is `stops at the same hop a local exchange stops at`.
 * Two agents on one instance cannot loop forever because every waking send
 * consumes one of the chain's hops; cross the boundary and that guard stops applying,
 * because the chain lives on a local record a peer never sees. A second, remote
 * number would be two answers to one question and would drift.
 *
 * The pin beside it is that the chain survives the envelope round trip, because
 * a bound that is not carried is not a bound.
 */

const newId = () => "chain-1";

describe("the remote hop guard", () => {
  // THE ONE THAT BITES.
  it("stops at the same hop a local exchange stops at", () => {
    expect(A2A_MAX_CAUSAL_HOPS).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS);
    const atLimit = { id: "chain-1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS };
    expect(advanceA2aHopChain(atLimit, newId)).toEqual({
      ok: false,
      hop: TEAM_CHAT_MAX_CAUSAL_HOPS + 1,
      limit: TEAM_CHAT_MAX_CAUSAL_HOPS,
    });
    // And it refuses rather than clamping: a clamp makes the bound unreachable
    // and the loop permanent.
    expect(advanceA2aHopChain({ id: "chain-1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS + 5 }, newId).ok).toBe(false);
  });

  it("starts a fresh chain when there is none, which is what a human in the path means", () => {
    expect(advanceA2aHopChain(undefined, newId)).toEqual({ ok: true, chain: { id: "chain-1", hop: 1 } });
    expect(advanceA2aHopChain({ id: "existing", hop: 3 }, newId)).toEqual({
      ok: true,
      chain: { id: "existing", hop: 4 },
    });
  });

  it("carries the chain through the envelope and back", () => {
    const bag = writePlayerOneWireEnvelope({
      author: { kind: "agent", displayName: "Rae" },
      chain: { id: "chain-7", hop: 4 },
    });
    const read = readPlayerOneWireEnvelope(bag);
    expect(read.ok ? read.envelope.chain : null).toEqual({ id: "chain-7", hop: 4 });
  });

  it("reads a peer's rubbish chain as no chain rather than as a fresh one", () => {
    // Through the runtime's own normaliser, so a peer cannot post a shape this
    // build reads differently from the local path that makes one.
    for (const chain of [null, "chain", { id: "x" }, { hop: 2 }, { id: "", hop: 2 }]) {
      expect(readA2aHopChain(chain)).toBeUndefined();
    }
    const bag = {
      [A2A_PLAYER_ONE_METADATA_KEY]: {
        v: A2A_PLAYER_ONE_WIRE_VERSION,
        author: { kind: "agent", displayName: "Rae" },
        chain: "nonsense",
      },
    };
    const read = readPlayerOneWireEnvelope(bag);
    expect(read.ok).toBe(true);
    expect(read.ok ? read.envelope.chain : "unset").toBeUndefined();
  });

  it("counts what is left", () => {
    expect(a2aHopsRemaining(undefined)).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS);
    expect(a2aHopsRemaining({ id: "c", hop: TEAM_CHAT_MAX_CAUSAL_HOPS })).toBe(0);
    expect(a2aHopsRemaining({ id: "c", hop: TEAM_CHAT_MAX_CAUSAL_HOPS + 9 })).toBe(0);
  });
});
