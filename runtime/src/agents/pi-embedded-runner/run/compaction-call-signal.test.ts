import { afterEach, describe, expect, it, vi } from "vitest";
import {
  markSessionCompacting,
  readCompactingEpisodeId,
  resetCompactingSessionsForTest,
} from "../../../gateway/session-activity.js";
import { recordCompactionEdge } from "../../compaction-service.js";

const emitted = vi.hoisted(
  () => [] as Array<{ runId: string; phase: string; completed?: boolean; sessionKey?: string }>,
);
vi.mock("../../compaction-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../compaction-status.js")>()),
  emitCompactionActivity: (signal: { runId: string; phase: string; completed?: boolean; sessionKey?: string }) =>
    emitted.push(signal),
}));

const { closeCompactionCallSignalIfOpen, compactionCallSignalId, openCompactionCallSignal } =
  await import("./compaction-call-signal.js");

const SESSION = "agent:main:chat:signal";

afterEach(() => {
  resetCompactingSessionsForTest();
  emitted.length = 0;
});

describe("the attempt's compaction call signal", () => {
  it("shows the compaction from the call's start, and ends it once when no compaction followed", () => {
    openCompactionCallSignal({ sessionKey: SESSION, runId: "run-1" });
    expect(readCompactingEpisodeId(SESSION)).toBe(compactionCallSignalId("run-1"));

    expect(closeCompactionCallSignalIfOpen({ sessionKey: SESSION, runId: "run-1", aborted: false })).toBe(true);
    expect(closeCompactionCallSignalIfOpen({ sessionKey: SESSION, runId: "run-1", aborted: false })).toBe(false);
    expect(readCompactingEpisodeId(SESSION)).toBeUndefined();
    expect(emitted).toEqual([
      { runId: "run-1", phase: "start", sessionKey: SESSION },
      { runId: "run-1", phase: "end", completed: false, sessionKey: SESSION },
    ]);
  });

  it("leaves the end to the compaction that follows the call", () => {
    openCompactionCallSignal({ sessionKey: SESSION, runId: "run-1" });
    // The compaction's own episode takes the session over and ends it.
    recordCompactionEdge({ operationId: "run-1:diag-1", state: "running", sessionKey: SESSION, signalRunId: "run-1" });
    recordCompactionEdge({
      operationId: "run-1:diag-1",
      state: "completed",
      sessionKey: SESSION,
      signalRunId: "run-1",
    });

    expect(closeCompactionCallSignalIfOpen({ sessionKey: SESSION, runId: "run-1", aborted: false })).toBe(false);
    expect(emitted.filter((signal) => signal.phase === "end")).toEqual([
      { runId: "run-1", phase: "end", completed: true, sessionKey: SESSION },
    ]);
  });

  it("keeps an episode a request already latched, and its id", () => {
    // As the request path latches it (compaction-service.ts, latchCompactionRequest).
    markSessionCompacting(SESSION, true, Date.now(), "episode-requested");
    openCompactionCallSignal({ sessionKey: SESSION, runId: "run-1" });

    expect(readCompactingEpisodeId(SESSION)).toBe("episode-requested");
    expect(closeCompactionCallSignalIfOpen({ sessionKey: SESSION, runId: "run-1", aborted: true })).toBe(false);
    expect(emitted).toEqual([{ runId: "run-1", phase: "start", sessionKey: SESSION }]);
  });
});
