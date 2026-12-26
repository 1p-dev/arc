import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CompactionRefusedAtRestart,
  listCompactionsRefusedAtRestart,
  noteCompactionRefusedAtRestart,
} from "../agents/compaction-refused-at-restart.js";
import type { SessionCompactionOutcome, SessionCompactionRequest } from "../agents/compaction-request.js";
import { restoreStateDirEnv, setStateDirEnv, snapshotStateDirEnv } from "../test-helpers/state-dir-env.js";
import type { BootJobs } from "./boot-jobs.js";
import {
  COMPACTION_AFTER_RESTART_MAX_AGE_MS,
  type CompactionAfterRestartDeps,
  runCompactionsRefusedAtRestart,
} from "./compaction-after-restart.js";
import { startIdleCompaction } from "./idle-compaction-live.js";

// A compaction the last process refused as it stopped is asked for once after the next start, over the real note file.

const REFUSED_AT = 1_000_000;
const noted: CompactionRefusedAtRestart = {
  sessionKey: "agent:main:main",
  sessionId: "session-1",
  source: "auto",
  refusedAt: REFUSED_AT,
};
const made: SessionCompactionOutcome = { status: "compacted", episodeId: "episode-1", by: "cache_call" };

let snapshot: ReturnType<typeof snapshotStateDirEnv>;
let stateDir = "";

beforeEach(() => {
  snapshot = snapshotStateDirEnv();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-after-restart-"));
  setStateDirEnv(stateDir);
});

afterEach(() => {
  restoreStateDirEnv(snapshot);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const lastRequest = {
  startedAt: REFUSED_AT - 5_000,
  provider: "p",
  model: "m",
  authProfileId: "account-a",
  promptTokens: 1,
};
const session = { sessionId: "session-1", transcriptPath: "/state/session-1.jsonl", lastRequest, account: "account-a" };
const newerTurn = { ...session, lastRequest: { ...lastRequest, startedAt: REFUSED_AT + 20 } };

function fakeDeps(overrides: Partial<CompactionAfterRestartDeps> = {}) {
  return {
    now: () => REFUSED_AT + 60_000,
    settle: vi.fn(async () => undefined),
    readSession: () => session,
    inTrash: () => false,
    poolChanged: () => false,
    compactedSince: () => false,
    compact: vi.fn(async (_request: SessionCompactionRequest, _noted: CompactionRefusedAtRestart) => made),
    draining: () => false,
    ...overrides,
  } satisfies CompactionAfterRestartDeps;
}

const run = (deps: CompactionAfterRestartDeps) => runCompactionsRefusedAtRestart(new AbortController().signal, deps);

describe("compactions the last process refused as it stopped", () => {
  it("are each asked for once, after the start has settled", async () => {
    const other = { ...noted, sessionKey: "agent:main:other", source: "user" as const };
    noteCompactionRefusedAtRestart(noted);
    noteCompactionRefusedAtRestart(other);
    const compact = vi.fn(async (_request: SessionCompactionRequest, _noted: CompactionRefusedAtRestart) => made);
    const deps = fakeDeps({ compact });
    await run(deps);
    expect(deps.settle).toHaveBeenCalledOnce();
    // On the last reply's model and account, and no other.
    const on = { route: { provider: "p", model: "m", authProfileId: "account-a" }, onlyRoute: true };
    expect(compact.mock.calls).toEqual([
      [
        {
          sessionKey: noted.sessionKey,
          sessionId: "session-1",
          source: "auto",
          autoCause: "trigger",
          joinRunningTurn: false,
          ...on,
        },
        noted,
      ],
      [{ sessionKey: other.sessionKey, sessionId: "session-1", source: "user", ...on }, other],
    ]);

    await run(deps);
    expect(compact).toHaveBeenCalledTimes(2);
  });

  it("cost a start that finds none nothing", async () => {
    const deps = fakeDeps();
    await run(deps);
    expect(deps.settle).not.toHaveBeenCalled();
  });

  it("are forgotten before they are asked for, so one that takes the gateway down is not asked for again", async () => {
    noteCompactionRefusedAtRestart(noted);
    const seen: number[] = [];
    await run(
      fakeDeps({
        compact: vi.fn(async () => {
          seen.push(listCompactionsRefusedAtRestart().length);
          throw new Error("failed");
        }),
      }),
    );
    expect(seen).toEqual([0]);
    expect(listCompactionsRefusedAtRestart()).toEqual([]);
  });

  it.each<[string, Partial<CompactionAfterRestartDeps>]>([
    ["the chat was reset", { readSession: () => ({ ...session, sessionId: "session-2" }) }],
    ["the chat is gone", { readSession: () => undefined }],
    ["the chat is in the Trash", { inTrash: () => true }],
    ["the chat has no measured reply", { readSession: () => ({ ...session, lastRequest: undefined }) }],
    ["the chat moved to another account", { readSession: () => ({ ...session, account: "account-b" }) }],
    ["the chat moved to another pool", { poolChanged: () => true }],
    ["it was compacted since", { compactedSince: () => true }],
    ["the transcript does not say whether it was", { compactedSince: () => "unknown" }],
    ["it was noted too long ago", { now: () => REFUSED_AT + COMPACTION_AFTER_RESTART_MAX_AGE_MS + 1 }],
    ["a newer turn had its own trigger", { readSession: () => newerTurn }],
  ])("are dropped when %s", async (_why, overrides) => {
    noteCompactionRefusedAtRestart(noted);
    const deps = fakeDeps(overrides);
    await run(deps);
    expect(deps.compact).not.toHaveBeenCalled();
    expect(listCompactionsRefusedAtRestart()).toEqual([]);
  });

  it("are dropped when the chat was compacted between the refusal and a newer turn", async () => {
    const asked = { ...noted, source: "agent" as const };
    const compactedAt = (at: number) =>
      fakeDeps({ readSession: () => newerTurn, compactedSince: ({ startedAt }) => at >= startedAt });
    noteCompactionRefusedAtRestart(asked);
    const since = compactedAt(REFUSED_AT + 10);
    await run(since);
    expect(since.compact).not.toHaveBeenCalled();

    noteCompactionRefusedAtRestart(asked);
    const before = compactedAt(REFUSED_AT - 10);
    await run(before);
    expect(before.compact).toHaveBeenCalledOnce();
  });

  it("are not asked for when the note can't be cleared", async () => {
    noteCompactionRefusedAtRestart(noted);
    const rename = vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error("read-only");
    });
    const deps = fakeDeps();
    try {
      await run(deps);
    } finally {
      rename.mockRestore();
    }
    expect(deps.compact).not.toHaveBeenCalled();
    expect(listCompactionsRefusedAtRestart()).toEqual([noted]);
  });

  it("stay noted when this process stops before or while it asks", async () => {
    noteCompactionRefusedAtRestart(noted);
    const stopped = fakeDeps({ draining: () => true });
    await run(stopped);
    expect(stopped.compact).not.toHaveBeenCalled();
    expect(listCompactionsRefusedAtRestart()).toEqual([noted]);

    let draining = false;
    await run(
      fakeDeps({
        draining: () => draining,
        compact: vi.fn(async () => {
          draining = true;
          return { status: "not_compacted", reason: "run_failed" } as const;
        }),
      }),
    );
    expect(listCompactionsRefusedAtRestart()).toEqual([noted]);
  });
});

it("the gateway starts the pass with its idle timer", () => {
  const started: string[] = [];
  const bootJobs: BootJobs = {
    start: (name) => void started.push(name),
    stop: async () => ({ timedOut: false, running: [] }),
  };
  startIdleCompaction({ bootJobs })();
  expect(started).toContain("compaction-after-restart");
});
