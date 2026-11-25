/**
 * Every turn records its origin on its session's row as it starts (`lastTurnStart`), whether or not it ends with a
 * measured reply, so a system entry after a gateway restart continues the turn that really came last (PR #205 round
 * 2, T-f68c23bbb670-p1).
 */

import { describe, expect, it, vi } from "vitest";
import type { RunEmbeddedPiAgentParams } from "./params.js";

const { persistSessionTurnStart } = await import("./session-last-turn-store.js");

type Mutate = (existing: Record<string, unknown> | undefined) => Record<string, unknown> | undefined;

async function startOn(existing: Record<string, unknown> | undefined, run: Partial<RunEmbeddedPiAgentParams>) {
  let written: Record<string, unknown> | undefined;
  const mutateSessionStoreEntry = vi.fn(async (params: { mutate: Mutate }) => {
    written = params.mutate(existing);
  });
  await persistSessionTurnStart(
    {
      sessionKey: "agent:arc-orch:subagent:a2a-lyra",
      sessionId: "s1",
      prompt: "work",
      ...run,
    } as RunEmbeddedPiAgentParams,
    { mutateSessionStoreEntry } as never,
  );
  return { written, mutateSessionStoreEntry };
}

describe("a turn's start on its session's row", () => {
  it("records a turn with no origin as none, over an earlier operator turn's start", async () => {
    const { written } = await startOn(
      { sessionId: "s1", lastTurnStart: { sessionId: "s1", origin: "operator" } },
      { inputProvenance: { kind: "inter_session", sourceTool: "teammate" } },
    );
    expect(written?.lastTurnStart).toEqual({ sessionId: "s1" });
  });

  it("records the turn's stamped origin and its own scheduled jobs", async () => {
    const { written } = await startOn(
      { sessionId: "s1" },
      {
        inputProvenance: {
          kind: "internal_system",
          sourceTool: "timer-callback",
          origin: "operator",
          scheduledJobs: ["t1"],
          scheduledJobMakers: { t1: { writtenBy: "operator", timer: true } },
        },
      },
    );
    expect(written?.lastTurnStart).toEqual({
      sessionId: "s1",
      origin: "operator",
      scheduledJobs: ["t1"],
      scheduledJobMakers: { t1: { writtenBy: "operator", timer: true } },
    });
  });

  // A-1125-28: a message another session sent carries its sender's jobs, which judge this turn only. A later system
  // entry continues what this records, so it records none of them.
  it("records none of the jobs a message from another session carried", async () => {
    const { written } = await startOn(
      { sessionId: "s1" },
      {
        inputProvenance: {
          kind: "inter_session",
          origin: "operator",
          scheduledJobs: ["t1"],
          scheduledJobMakers: { t1: { makerSessionKey: "agent:ops-manager:subagent:lead", timer: true } },
        },
      },
    );
    expect(written?.lastTurnStart).toEqual({ sessionId: "s1", origin: "operator" });
  });

  it("never writes onto another transcript's row, and writes nothing for a run that is not a turn", async () => {
    expect((await startOn({ sessionId: "s2" }, { messageOrigin: "operator" })).written).toBeUndefined();
    expect((await startOn(undefined, { messageOrigin: "operator" })).written).toBeUndefined();
    const dry = await startOn({ sessionId: "s1" }, { promptDryRun: true } as Partial<RunEmbeddedPiAgentParams>);
    expect(dry.mutateSessionStoreEntry).not.toHaveBeenCalled();
  });
});
