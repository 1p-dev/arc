/**
 * A turn's start on its row carries the id the run minted (`turnStartId`), which the run also stamps on its messages
 * in the transcript, so a read after a restart can tell whether the row's start is the latest turn
 * (`sessions/turn-start-transcript.ts`; PR #205 round 3, P2; T-inside-rule).
 */

import { describe, expect, it, vi } from "vitest";
import type { RunEmbeddedPiAgentParams } from "./params.js";

const { persistSessionTurnStart } = await import("./session-last-turn-store.js");

type Mutate = (existing: Record<string, unknown> | undefined) => Record<string, unknown> | undefined;

const RUN = { sessionKey: "agent:arc-orch:subagent:a2a-lyra", sessionId: "s1", prompt: "work" };

describe("the turn-start id on the row", () => {
  it("is written with the start, over the earlier turn's", async () => {
    let written: Record<string, unknown> | undefined;
    const mutateSessionStoreEntry = vi.fn(async (params: { mutate: Mutate }) => {
      written = params.mutate({
        sessionId: "s1",
        lastTurnStart: { sessionId: "s1", turnStartId: "t1", origin: "operator" },
      });
    });
    await persistSessionTurnStart(
      { ...RUN, turnStartId: "t2" } as RunEmbeddedPiAgentParams,
      {
        mutateSessionStoreEntry,
      } as never,
    );
    expect(written?.lastTurnStart).toEqual({ sessionId: "s1", turnStartId: "t2" });
  });

  it("a failed write is swallowed, so the turn still runs; the row keeps the earlier id", async () => {
    const mutateSessionStoreEntry = vi.fn(async () => {
      throw new Error("store will not write");
    });
    await expect(
      persistSessionTurnStart(
        { ...RUN, turnStartId: "t2", messageOrigin: "contact" } as RunEmbeddedPiAgentParams,
        {
          mutateSessionStoreEntry,
        } as never,
      ),
    ).resolves.toBeUndefined();
  });
});
