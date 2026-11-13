import { afterEach, describe, expect, it, vi } from "vitest";
import {
  markSessionCompacting,
  readCompactingEpisodeId,
  resetCompactingSessionsForTest,
} from "../../../gateway/session-activity.js";
import { openCompactionActivity, resetCompactionActivityForTest } from "../../compaction-activity.js";
import { recordCompactionEdge } from "../../compaction-service.js";

type Frame = { runId: string; phase: string; completed?: boolean; sessionKey?: string; episodeId?: string };
const emitted = vi.hoisted(() => [] as Frame[]);
vi.mock("../../compaction-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../compaction-status.js")>()),
  emitCompactionActivity: (signal: Frame) => emitted.push(signal),
}));

const { closeCompactionCallSignalIfOpen, openCompactionCallSignal, readCompactionCallSignalEpisodeId } =
  await import("./compaction-call-signal.js");

const SESSION = "agent:main:chat:signal";

afterEach(() => {
  resetCompactingSessionsForTest();
  resetCompactionActivityForTest();
  emitted.length = 0;
});

describe("the attempt's compaction call signal", () => {
  it("shows the compaction from the call's start, and ends it once when no compaction followed", () => {
    openCompactionCallSignal({ sessionKey: SESSION, runId: "run-1" });
    const episodeId = readCompactionCallSignalEpisodeId({ sessionKey: SESSION, runId: "run-1" });
    expect(episodeId).toMatch(/^run-1:cache-call-/);
    expect(readCompactingEpisodeId(SESSION)).toBe(episodeId);

    expect(closeCompactionCallSignalIfOpen({ sessionKey: SESSION, runId: "run-1", aborted: false })).toBe(true);
    expect(closeCompactionCallSignalIfOpen({ sessionKey: SESSION, runId: "run-1", aborted: false })).toBe(false);
    expect(readCompactingEpisodeId(SESSION)).toBeUndefined();
    // Each frame names the episode, as the chat's start does.
    expect(emitted).toEqual([
      { runId: "run-1", phase: "start", sessionKey: SESSION, episodeId },
      { runId: "run-1", phase: "end", completed: false, sessionKey: SESSION, episodeId },
    ]);
  });

  it("opens a new episode for each call, so two compactions of one run are two episodes", () => {
    openCompactionCallSignal({ sessionKey: SESSION, runId: "run-1" });
    const first = readCompactionCallSignalEpisodeId({ sessionKey: SESSION, runId: "run-1" });
    closeCompactionCallSignalIfOpen({ sessionKey: SESSION, runId: "run-1", aborted: false });
    openCompactionCallSignal({ sessionKey: SESSION, runId: "run-1" });
    const second = readCompactionCallSignalEpisodeId({ sessionKey: SESSION, runId: "run-1" });

    expect(second).toMatch(/^run-1:cache-call-/);
    expect(second).not.toBe(first);
  });

  it("names the episode only to the run whose call opened it", () => {
    openCompactionCallSignal({ sessionKey: SESSION, runId: "run-1" });

    expect(readCompactionCallSignalEpisodeId({ sessionKey: SESSION, runId: "run-2" })).toBeUndefined();
    expect(readCompactionCallSignalEpisodeId({ sessionKey: "agent:main:chat:other", runId: "run-1" })).toBeUndefined();
    expect(closeCompactionCallSignalIfOpen({ sessionKey: SESSION, runId: "run-2", aborted: false })).toBe(false);
  });

  it("leaves the end to the compaction that follows the call, which writes under the call's episode", () => {
    openCompactionCallSignal({ sessionKey: SESSION, runId: "run-1" });
    // As run.ts and the compactor under it do (run.ts, readCompactionCallSignalEpisodeId).
    const episodeId = readCompactionCallSignalEpisodeId({ sessionKey: SESSION, runId: "run-1" }) ?? "run-1:diag-1";
    recordCompactionEdge({ operationId: episodeId, state: "running", sessionKey: SESSION, signalRunId: "run-1" });
    expect(readCompactingEpisodeId(SESSION)).toBe(episodeId);
    recordCompactionEdge({
      operationId: episodeId,
      state: "completed",
      sessionKey: SESSION,
      signalRunId: "run-1",
    });

    expect(closeCompactionCallSignalIfOpen({ sessionKey: SESSION, runId: "run-1", aborted: false })).toBe(false);
    expect(emitted.filter((signal) => signal.phase === "end")).toEqual([
      { runId: "run-1", phase: "end", completed: true, sessionKey: SESSION, episodeId },
    ]);
  });

  it("keeps an episode a request already latched, and its id", () => {
    // As the request path latches it (compaction-service.ts, latchCompactionRequest).
    markSessionCompacting(SESSION, true, Date.now(), "episode-requested");
    openCompactionCallSignal({ sessionKey: SESSION, runId: "run-1" });

    expect(readCompactingEpisodeId(SESSION)).toBe("episode-requested");
    expect(readCompactionCallSignalEpisodeId({ sessionKey: SESSION, runId: "run-1" })).toBeUndefined();
    expect(closeCompactionCallSignalIfOpen({ sessionKey: SESSION, runId: "run-1", aborted: true })).toBe(false);
    expect(emitted).toEqual([{ runId: "run-1", phase: "start", sessionKey: SESSION, episodeId: "episode-requested" }]);
  });

  it("names a request's episode on the frame as the chat's start named it", () => {
    // A request latched the episode and announced it, as latchCompactionRequest does.
    markSessionCompacting(SESSION, true, Date.now(), "episode-requested");
    openCompactionActivity({ sessionKey: SESSION, episodeId: "episode-requested", heldByRequest: true });
    openCompactionCallSignal({ sessionKey: SESSION, runId: "compact-episode-requested" });

    expect(emitted).toEqual([
      { runId: "compact-episode-requested", phase: "start", sessionKey: SESSION, episodeId: "episode-requested" },
    ]);
  });
});
