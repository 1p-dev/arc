/**
 * The sweep: its call budget, its short circuits, its cache, and the one chat
 * notice.
 *
 * The budget is a rule, not an aspiration (operator, 2026-09-12): one timer for
 * the gateway, one health read per source on a Fold that carries fold#44, stats
 * plus status where it does not, one job list for the whole pass, and nothing
 * at all when the instance has no Fold sources. These cases count the calls.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FOLD_MAI_HEALTH_BODY, FOLD_HEALTH_BODY_WITHOUT_REPORT } from "../helpers/fold-index-health-fixture.js";

const sweepTargets = vi.fn();

vi.mock("../../runtime/src/knowledge/fold-runtime/service.js", async () => {
  const actual = await vi.importActual<typeof import("../../runtime/src/knowledge/fold-runtime/service.js")>(
    "../../runtime/src/knowledge/fold-runtime/service.js",
  );
  return { ...actual, getFoldRuntimeService: () => ({ sweepTargets }) };
});

vi.mock("../../runtime/src/knowledge/fold-endpoint-url.js", async () => {
  const actual = await vi.importActual<typeof import("../../runtime/src/knowledge/fold-endpoint-url.js")>(
    "../../runtime/src/knowledge/fold-endpoint-url.js",
  );
  return { ...actual, isFoldConfigured: () => foldConfigured };
});

let foldConfigured = true;

const {
  listFoldUnindexedEntries,
  readFoldUnindexedEntry,
  findFoldUnindexedEntryByProject,
  foldRetryPathsForSource,
  foldUnindexedRpcPayload,
  resetFoldUnindexedCacheForTests,
} = await import("../../runtime/src/knowledge/fold-unindexed.js");
const {
  runFoldUnindexedSweep,
  indexFoldJobsByProject,
  jitterFoldUnindexedInterval,
  maybeRunFoldUnindexedSweep,
  resetFoldUnindexedSchedulerForTests,
  resolveFoldUnindexedSweepIntervalMs,
} = await import("../../runtime/src/knowledge/fold-unindexed-sweep.js");

type Calls = string[];

/**
 * The rows `listJobs` hands back.
 *
 * Typed rather than inferred: every fake below starts with an empty list, which
 * infers `never[]` and makes a later `client.listJobs = ...` with real rows a
 * type error in a file whose tests all pass.
 */
type JobRow = {
  id: string;
  job_type: string;
  status: string;
  project_id: string;
  failed_items: number;
};
type JobPage = { jobs: JobRow[]; total: number };

function clientWithReport(calls: Calls) {
  return {
    getProjectIndexHealth: async (id: string) => {
      calls.push(`health ${id}`);
      return {
        supported: true as const,
        report: {
          verdict: "degraded",
          files_seen: 740,
          files_indexed: 722,
          files_skipped: 18,
          files_failed: 0,
          unindexed_by_reason: { file_too_large: 18 },
          failed_by_stage: {},
          unindexed: Array.from({ length: 18 }, (_, index) => ({
            path: `exports/chat-${index}.json`,
            size: 40_000_000,
            reason: "file_too_large",
            failure_stage: null,
            transient: false,
            origin: "indexer",
            last_attempt: null,
            job_id: null,
          })),
          page: { offset: 0, limit: 200, total: 18, has_more: false },
          last_index_job: null,
          last_reindex_job: null,
          heal_history: [],
          shape: "nested" as const,
        },
      };
    },
    getProjectStats: async (id: string) => {
      calls.push(`stats ${id}`);
      throw new Error("should not be called when the report exists");
    },
    getProjectStatus: async (id: string) => {
      calls.push(`status ${id}`);
      throw new Error("should not be called when the report exists");
    },
    listJobs: async (): Promise<JobPage> => {
      calls.push("jobs");
      return { jobs: [], total: 0 };
    },
  };
}

function clientWithoutReport(calls: Calls, gap = { seen: 745, indexed: 722, skipped: 5 }) {
  return {
    getProjectIndexHealth: async (id: string) => {
      calls.push(`health ${id}`);
      return { supported: false as const, reason: "report_missing" as const };
    },
    getProjectStats: async (id: string) => {
      calls.push(`stats ${id}`);
      return {
        project_id: id,
        project_slug: id,
        total_memories: 10,
        memories_by_type: {},
        memories_by_source: {},
        total_links: 0,
        total_vectors: 10,
        files_skipped: gap.skipped,
        skipped_by_reason: { tiny_file: 2, binary_file: 3 },
      };
    },
    getProjectStatus: async (id: string) => {
      calls.push(`status ${id}`);
      return {
        health: { status: "healthy" },
        filesystem: { indexable_files_estimate: gap.seen, indexed_files_count: gap.indexed },
      };
    },
    listJobs: async (): Promise<JobPage> => {
      calls.push("jobs");
      return { jobs: [], total: 0 };
    },
  };
}

function target(
  id: string,
  client: unknown,
  endpointKey = "https://fold.example.test",
  credentialKey = "cred-default",
) {
  return {
    runtime_id: `rt-${id}`,
    project: { id, slug: id, name: id },
    client,
    endpointKey,
    credentialKey,
  };
}

const noNotices = { deliver: null } as const;

beforeEach(() => {
  foldConfigured = true;
  resetFoldUnindexedCacheForTests();
  sweepTargets.mockReset();
});

afterEach(() => {
  resetFoldUnindexedCacheForTests();
});

describe("the unindexed sweep", () => {
  it("makes one health read per source on a Fold that carries fold#44", async () => {
    const calls: Calls = [];
    const client = clientWithReport(calls);
    sweepTargets.mockResolvedValue([target("a", client), target("b", client)]);

    const result = await runFoldUnindexedSweep(noNotices);

    expect(result.ran).toBe(true);
    expect(result.sources).toBe(2);
    expect(result.withReport).toBe(2);
    // One job list for the pass, then one health read each. Never per-project jobs.
    expect(calls).toEqual(["jobs", "health a", "health b"]);
    expect(readFoldUnindexedEntry("rt-a")?.block.actionable).toBe(18);
  });

  it("recognises the report on the body Fold 0.5.57 actually serves, through the real client", async () => {
    // The bug this lane exists to fix, end to end. mai ran 0.5.57 with the
    // report nested under `index` while this runtime read the top level, so a
    // sweep over a server that HAD the report logged "0 with fold#44 report"
    // and every surface fell back to counts. The fake clients above cannot
    // catch that: only the real client over the real body can.
    const { FoldClient } = await import("../../runtime/src/knowledge/fold-client.js");
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL) => {
      asked.push(String(url));
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => (String(url).includes("/health") ? FOLD_MAI_HEALTH_BODY : { jobs: [], total: 0 }),
        text: async () => "",
      } as unknown as Response;
    });
    const client = new FoldClient("https://fold.example.test", "t");
    sweepTargets.mockResolvedValue([target("example-project", client)]);

    const result = await runFoldUnindexedSweep(noNotices);

    expect(result.withReport).toBe(1);
    expect(result.line).toContain("1 with fold#44 report");
    expect(asked.some((url) => url.includes("files_limit=200"))).toBe(true);
    const block = readFoldUnindexedEntry("rt-example-project")?.block;
    expect(block?.source).toBe("health_report");
    expect(block?.seen).toBe(1045);
    expect(block?.indexed).toBe(1023);
    expect(block?.byReason).toEqual({ tiny_file: 22 });
    // mai's own numbers: 22 tiny files, none of which anyone should act on,
    // beside a verdict Fold reached from a failed job.
    expect(block?.actionable).toBe(0);
    expect(block?.verdict).toBe("degraded");
    expect(block?.summary).toBe("Fold reports this index degraded.");
    vi.unstubAllGlobals();
  });

  it("falls back on the same route when the body carries no report", async () => {
    const { FoldClient } = await import("../../runtime/src/knowledge/fold-client.js");
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const path = String(url);
      const body = path.includes("/health")
        ? FOLD_HEALTH_BODY_WITHOUT_REPORT
        : path.includes("/stats")
          ? { project_id: "p", project_slug: "p", total_memories: 1, memories_by_type: {}, memories_by_source: {}, total_links: 0, total_vectors: 1, files_skipped: 0 }
          : path.includes("/status")
            ? { health: { status: "healthy" }, filesystem: { indexable_files_estimate: 10, indexed_files_count: 10 } }
            : { jobs: [], total: 0 };
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => body,
        text: async () => "",
      } as unknown as Response;
    });
    const client = new FoldClient("https://fold.example.test", "t");
    sweepTargets.mockResolvedValue([target("old", client)]);

    const result = await runFoldUnindexedSweep(noNotices);

    expect(result.withReport).toBe(0);
    expect(readFoldUnindexedEntry("rt-old")?.block.source).toBe("stats_status");
    vi.unstubAllGlobals();
  });

  it("asks the endpoint about fold#44 once a pass, then goes straight to stats and status", async () => {
    const calls: Calls = [];
    const client = clientWithoutReport(calls);
    sweepTargets.mockResolvedValue([target("a", client), target("b", client), target("c", client)]);

    const result = await runFoldUnindexedSweep(noNotices);

    expect(result.withReport).toBe(0);
    // ONE probe, not three: whether a server has the report is a property of
    // the endpoint, and re-asking per project would triple the pass.
    expect(calls.filter((call) => call.startsWith("health"))).toEqual(["health a"]);
    expect(calls.filter((call) => call.startsWith("stats"))).toHaveLength(3);
    expect(calls.filter((call) => call.startsWith("status"))).toHaveLength(3);
    expect(result.calls).toBe(8); // 1 jobs + 1 probe + 3 stats + 3 status
  });

  it("probes each endpoint separately, because one may be upgraded and another not", async () => {
    const calls: Calls = [];
    sweepTargets.mockResolvedValue([
      target("a", clientWithoutReport(calls), "https://old.example.test"),
      target("b", clientWithReport(calls), "https://new.example.test"),
    ]);

    const result = await runFoldUnindexedSweep(noNotices);

    expect(result.withReport).toBe(1);
    expect(calls.filter((call) => call.startsWith("health"))).toEqual(["health a", "health b"]);
  });

  /**
   * One endpoint, two credentials, and Fold answers 404 both for a route it
   * does not serve and for a project the asking token cannot see. Sharing one
   * probe across both views is how mai's three second-credential sources lost
   * their file lists while the other 84 kept theirs.
   */
  it("probes each credential's view of an endpoint separately", async () => {
    const calls: Calls = [];
    sweepTargets.mockResolvedValue([
      target("a", clientWithReport(calls), "https://fold.example.test", "cred-default"),
      target("b", clientWithoutReport(calls), "https://fold.example.test", "cred-second"),
      target("c", clientWithReport(calls), "https://fold.example.test", "cred-default"),
    ]);

    const result = await runFoldUnindexedSweep(noNotices);

    // Two probes for two views, not one for the endpoint -- and `c` rides the
    // answer its own credential's probe already gave.
    expect(calls.filter((call) => call.startsWith("health")).toSorted()).toEqual([
      "health a",
      "health b",
      "health c",
    ]);
    expect(result.withReport).toBe(2);
    expect(readFoldUnindexedEntry("rt-c")?.block.source).toBe("health_report");
    expect(readFoldUnindexedEntry("rt-b")?.block.source).toBe("stats_status");
  });

  it("still asks once per pass when every source shares one credential", async () => {
    const calls: Calls = [];
    const client = clientWithoutReport(calls);
    sweepTargets.mockResolvedValue([target("a", client), target("b", client), target("c", client)]);

    await runFoldUnindexedSweep(noNotices);

    // The credential key is the same for all three, so the budget the operator
    // set is unchanged: one probe, then stats and status per project.
    expect(calls.filter((call) => call.startsWith("health"))).toEqual(["health a"]);
  });

  it("makes no Fold call at all when the instance has no Fold sources", async () => {
    sweepTargets.mockResolvedValue([]);

    const result = await runFoldUnindexedSweep(noNotices);

    expect(result).toMatchObject({ ran: true, reason: "no_sources", sources: 0, calls: 0 });
    expect(listFoldUnindexedEntries()).toEqual([]);
  });

  it("makes no call and touches nothing when Fold is not configured", async () => {
    foldConfigured = false;

    const result = await runFoldUnindexedSweep(noNotices);

    expect(result).toMatchObject({ ran: false, reason: "not_configured", calls: 0 });
    expect(sweepTargets).not.toHaveBeenCalled();
  });

  it("empties the cache when the last source goes, so no strip outlives its source", async () => {
    const calls: Calls = [];
    sweepTargets.mockResolvedValueOnce([target("a", clientWithReport(calls))]);
    await runFoldUnindexedSweep(noNotices);
    expect(listFoldUnindexedEntries()).toHaveLength(1);

    sweepTargets.mockResolvedValueOnce([]);
    await runFoldUnindexedSweep(noNotices);

    expect(listFoldUnindexedEntries()).toEqual([]);
    expect(readFoldUnindexedEntry("rt-a")).toBeNull();
  });

  it("keeps a source whose read failed out of the cache rather than caching a zero", async () => {
    const calls: Calls = [];
    const broken = {
      getProjectIndexHealth: async () => {
        throw new Error("connection refused");
      },
      getProjectStats: async () => {
        throw new Error("connection refused");
      },
      getProjectStatus: async () => {
        throw new Error("connection refused");
      },
      listJobs: async () => ({ jobs: [], total: 0 }),
    };
    sweepTargets.mockResolvedValue([target("a", clientWithReport(calls)), target("b", broken)]);

    const result = await runFoldUnindexedSweep(noNotices);

    expect(result.unreadable).toBe(1);
    expect(result.sources).toBe(1);
    expect(readFoldUnindexedEntry("rt-b")).toBeNull();
  });

  it("carries the last job's per-file failures from the single job read", async () => {
    const calls: Calls = [];
    const client = clientWithoutReport(calls, { seen: 100, indexed: 98, skipped: 0 });
    client.listJobs = async () => {
      calls.push("jobs");
      return {
        jobs: [
          { id: "j1", job_type: "index_repo", status: "completed", project_id: "a", failed_items: 2 },
          { id: "j0", job_type: "search", status: "completed", project_id: "a", failed_items: 99 },
        ],
        total: 2,
      };
    };
    sweepTargets.mockResolvedValue([target("a", client)]);

    await runFoldUnindexedSweep(noNotices);

    expect(readFoldUnindexedEntry("rt-a")?.block.failed).toBe(2);
  });
});

describe("the chat notice", () => {
  function noticeHarness() {
    const delivered: Array<{ runtimeIds: string[]; text: string }> = [];
    let persisted = { version: 1, sources: {} as Record<string, { count: number; noticedAt: string }> };
    return {
      delivered,
      deps: {
        deliver: ({ entries, text }: { entries: ReadonlyArray<{ runtimeId: string }>; text: string }) => {
          delivered.push({ runtimeIds: entries.map((entry) => entry.runtimeId), text });
        },
        readNotices: () => structuredClone(persisted),
        writeNotices: (next: typeof persisted) => {
          persisted = structuredClone(next);
        },
      },
      state: () => persisted,
    };
  }

  it("fires once on a rise and stays silent while the count holds", async () => {
    const calls: Calls = [];
    const harness = noticeHarness();
    sweepTargets.mockResolvedValue([target("train-the-brain", clientWithReport(calls))]);

    await runFoldUnindexedSweep(harness.deps);
    await runFoldUnindexedSweep(harness.deps);
    await runFoldUnindexedSweep(harness.deps);

    expect(harness.delivered).toHaveLength(1);
    expect(harness.delivered[0].text).toBe(
      '18 files not indexed in train-the-brain: 18 over the size limit. Say "prepare them" and I will split, exclude or retry them.',
    );
    expect(harness.state().sources["rt-train-the-brain"].count).toBe(18);
  });

  it("says nothing when the count falls, and measures the next rise from the new floor", async () => {
    const harness = noticeHarness();
    const calls: Calls = [];
    sweepTargets.mockResolvedValue([target("a", clientWithoutReport(calls, { seen: 120, indexed: 100, skipped: 0 }))]);
    await runFoldUnindexedSweep(harness.deps);
    expect(harness.delivered).toHaveLength(1); // 20

    sweepTargets.mockResolvedValue([target("a", clientWithoutReport(calls, { seen: 105, indexed: 100, skipped: 0 }))]);
    await runFoldUnindexedSweep(harness.deps);
    expect(harness.delivered).toHaveLength(1); // fell to 5: silence
    expect(harness.state().sources["rt-a"].count).toBe(5);

    sweepTargets.mockResolvedValue([target("a", clientWithoutReport(calls, { seen: 111, indexed: 100, skipped: 0 }))]);
    await runFoldUnindexedSweep(harness.deps);
    expect(harness.delivered).toHaveLength(2); // rose to 11: one more line
  });

  it("never fires for a source with nothing actionable", async () => {
    const harness = noticeHarness();
    const calls: Calls = [];
    sweepTargets.mockResolvedValue([target("a", clientWithoutReport(calls, { seen: 45, indexed: 40, skipped: 5 }))]);

    await runFoldUnindexedSweep(harness.deps);

    expect(harness.delivered).toEqual([]);
  });

  it("does not record a notice it could not deliver, so the next pass tries again", async () => {
    const calls: Calls = [];
    let fail = true;
    const delivered: string[] = [];
    let persisted = { version: 1, sources: {} as Record<string, { count: number; noticedAt: string }> };
    const deps = {
      deliver: () => {
        if (fail) {
          throw new Error("session queue unavailable");
        }
        delivered.push("ok");
      },
      readNotices: () => structuredClone(persisted),
      writeNotices: (next: typeof persisted) => {
        persisted = structuredClone(next);
      },
    };
    sweepTargets.mockResolvedValue([target("a", clientWithReport(calls))]);

    await runFoldUnindexedSweep(deps);
    expect(delivered).toEqual([]);
    expect(persisted.sources["rt-a"]).toBeUndefined();

    fail = false;
    await runFoldUnindexedSweep(deps);
    expect(delivered).toEqual(["ok"]);
  });
});

describe("what the RPCs read", () => {
  it("serves the cache with no Fold call, and says so when no pass has run", async () => {
    expect(foldUnindexedRpcPayload()).toEqual({
      sources: [],
      actionableTotal: 0,
      checkedAt: null,
      sweepFailed: false,
    });

    const calls: Calls = [];
    sweepTargets.mockResolvedValue([target("a", clientWithReport(calls)), target("b", clientWithReport(calls))]);
    await runFoldUnindexedSweep(noNotices);

    const payload = foldUnindexedRpcPayload();
    expect(payload.sources).toHaveLength(2);
    expect(payload.actionableTotal).toBe(36);
    expect(payload.checkedAt).not.toBeNull();
    expect(payload.sources[0]).toMatchObject({ runtime_id: expect.stringMatching(/^rt-/u), source: "health_report" });
  });

  it("carries the counts but no file list on a Fold without fold#44", async () => {
    const calls: Calls = [];
    sweepTargets.mockResolvedValue([target("a", clientWithoutReport(calls))]);
    await runFoldUnindexedSweep(noNotices);

    const [source] = foldUnindexedRpcPayload().sources;
    expect(source.source).toBe("stats_status");
    expect(source.files).toEqual([]);
    expect(source.actionable).toBe(18);
    expect(source.skipped).toBe(5);
    expect(source.byReason).toEqual({ tiny_file: 2, binary_file: 3 });
  });
});

describe("one notice per pass, not one per source", () => {
  /**
   * The first pass on mai delivered SIX separate turns into the operator's main
   * chat inside the same second -- 1,171 files on one index, 27 on another,
   * then four with a single file each. One fact, six wakes. A pass says one
   * thing now, and these pin the shape of it.
   */
  function multiSourceHarness() {
    const delivered: Array<{ runtimeIds: string[]; text: string }> = [];
    let persisted = { version: 1, sources: {} as Record<string, { count: number; noticedAt: string }> };
    return {
      delivered,
      deps: {
        deliver: ({ entries, text }: { entries: ReadonlyArray<{ runtimeId: string }>; text: string }) => {
          delivered.push({ runtimeIds: entries.map((entry) => entry.runtimeId), text });
        },
        readNotices: () => structuredClone(persisted),
        writeNotices: (next: typeof persisted) => {
          persisted = structuredClone(next);
        },
      },
      state: () => persisted,
    };
  }

  /** A source with exactly `gap` unaccounted files, as today's Fold reports it. */
  function gapTarget(name: string, gap: number, calls: Calls) {
    return target(name, clientWithoutReport(calls, { seen: 1_000 + gap, indexed: 1_000, skipped: 0 }));
  }

  it("delivers ONE notice for six risen sources, biggest first, capped at five", async () => {
    const calls: Calls = [];
    const harness = multiSourceHarness();
    sweepTargets.mockResolvedValue([
      gapTarget("Suki", 1, calls),
      gapTarget("Player One", 1_171, calls),
      gapTarget("Wanda", 1, calls),
      gapTarget("Node-RED Automator", 7, calls),
      gapTarget("agent-test-1", 27, calls),
      gapTarget("Yuna", 1, calls),
    ]);

    const result = await runFoldUnindexedSweep(harness.deps);

    expect(harness.delivered).toHaveLength(1);
    expect(result.noticed).toHaveLength(6);
    const lines = harness.delivered[0].text.split("\n");
    expect(lines[0]).toBe("Fold could not index files in 6 search indexes.");
    // Biggest first, and each source named by the name Player One knows it by.
    expect(lines[1]).toContain("1,171 files not indexed in Player One");
    expect(lines[2]).toContain("27 files not indexed in agent-test-1");
    expect(lines[3]).toContain("7 files not indexed in Node-RED Automator");
    // A header, five named sources, the remainder counted, the invitation.
    expect(lines).toHaveLength(8);
    expect(lines[6]).toBe("+1 more source.");
    // The invitation appears exactly ONCE, at the end.
    expect(lines[7]).toBe('Say "prepare them" and I will split, exclude or retry them.');
    expect(harness.delivered[0].text.match(/prepare them/gu)).toHaveLength(1);
  });

  it("keeps the single-source notice as one plain sentence, with no header", async () => {
    const calls: Calls = [];
    const harness = multiSourceHarness();
    sweepTargets.mockResolvedValue([gapTarget("Player One", 1_171, calls)]);

    await runFoldUnindexedSweep(harness.deps);

    expect(harness.delivered[0].text).toBe(
      '1,171 files not indexed in Player One: 1,171 Fold saw but did not index or report. ' +
        'Say "prepare them" and I will split, exclude or retry them.',
    );
  });

  it("records every source the one notice covered, so the next pass is silent", async () => {
    const calls: Calls = [];
    const harness = multiSourceHarness();
    sweepTargets.mockResolvedValue([gapTarget("Player One", 1_171, calls), gapTarget("Suki", 1, calls)]);

    await runFoldUnindexedSweep(harness.deps);
    await runFoldUnindexedSweep(harness.deps);

    expect(harness.delivered).toHaveLength(1);
    expect(harness.state().sources["rt-Player One"].count).toBe(1_171);
    expect(harness.state().sources["rt-Suki"].count).toBe(1);
  });

  it("names only the sources that ROSE, leaving a steady one out of the notice", async () => {
    const calls: Calls = [];
    const harness = multiSourceHarness();
    sweepTargets.mockResolvedValue([gapTarget("Player One", 5, calls), gapTarget("Suki", 1, calls)]);
    await runFoldUnindexedSweep(harness.deps);
    expect(harness.delivered).toHaveLength(1);

    // Player One climbs, Suki holds.
    sweepTargets.mockResolvedValue([gapTarget("Player One", 9, calls), gapTarget("Suki", 1, calls)]);
    await runFoldUnindexedSweep(harness.deps);

    expect(harness.delivered).toHaveLength(2);
    expect(harness.delivered[1].runtimeIds).toEqual(["rt-Player One"]);
    expect(harness.delivered[1].text).not.toContain("Suki");
  });

  it("records nothing when the one delivery fails, so the whole set is retried", async () => {
    const calls: Calls = [];
    let fail = true;
    let persisted = { version: 1, sources: {} as Record<string, { count: number; noticedAt: string }> };
    const delivered: string[][] = [];
    const deps = {
      deliver: ({ entries }: { entries: ReadonlyArray<{ runtimeId: string }> }) => {
        if (fail) {
          throw new Error("session queue unavailable");
        }
        delivered.push(entries.map((entry) => entry.runtimeId));
      },
      readNotices: () => structuredClone(persisted),
      writeNotices: (next: typeof persisted) => {
        persisted = structuredClone(next);
      },
    };
    sweepTargets.mockResolvedValue([gapTarget("Player One", 5, calls), gapTarget("Suki", 1, calls)]);

    await runFoldUnindexedSweep(deps);
    expect(persisted.sources).toEqual({});

    fail = false;
    await runFoldUnindexedSweep(deps);
    expect(delivered).toEqual([["rt-Player One", "rt-Suki"]]);
  });
});

describe("what a retry sends when the caller names nothing", () => {
  /**
   * The list is the point. Before this, a retry with no paths reindexed the
   * whole project and Fold walked a corpus to rediscover files the sweep had
   * already written down. An agent calling the RPC by runtime id now gets the
   * same targeted job the strip's Retry button sends.
   */
  async function sweepOneSource() {
    const calls: Calls = [];
    sweepTargets.mockResolvedValue([target("a", clientWithReport(calls))]);
    await runFoldUnindexedSweep(noNotices);
  }

  it("uses the cached list, failures and retries first", async () => {
    await sweepOneSource();

    const paths = foldRetryPathsForSource("rt-a");
    expect(paths).toHaveLength(18);
    expect(paths[0]).toBe("exports/chat-0.json");
  });

  it("obeys a caller who names paths, without consulting the cache", async () => {
    await sweepOneSource();

    expect(foldRetryPathsForSource("rt-a", ["one.md"])).toEqual(["one.md"]);
    // Even an empty list: "these files" with none named is the caller saying
    // the project, not an invitation to substitute our own idea of the set.
    expect(foldRetryPathsForSource("rt-a", [])).toEqual([]);
  });

  it("names nothing for a source no pass has covered, so the caller reindexes the project", () => {
    expect(foldRetryPathsForSource("rt-never-swept")).toEqual([]);
  });
});

describe("finding a source by the id a caller happens to hold", () => {
  it("resolves a Fold project id or slug, which is what the memory-system and workspace RPCs carry", async () => {
    const calls: Calls = [];
    sweepTargets.mockResolvedValue([target("train-the-brain", clientWithReport(calls))]);
    await runFoldUnindexedSweep(noNotices);

    // The cache is keyed by runtime id (endpoint + project), but a caller
    // arrives holding `fold_project_id` or a workspace's `foldProjectId`.
    expect(findFoldUnindexedEntryByProject("train-the-brain")?.runtimeId).toBe("rt-train-the-brain");
    expect(readFoldUnindexedEntry("rt-train-the-brain")?.project.id).toBe("train-the-brain");
    expect(findFoldUnindexedEntryByProject("someone-elses-project")).toBeNull();
    expect(findFoldUnindexedEntryByProject(null)).toBeNull();
    expect(findFoldUnindexedEntryByProject("  ")).toBeNull();
  });
});

describe("sweep helpers", () => {
  it("takes each project's newest indexing job and ignores its search jobs", () => {
    const byProject = indexFoldJobsByProject([
      { id: "j3", job_type: "search", status: "completed", project_id: "a", failed_items: 7 },
      { id: "j2", job_type: "index_repo", status: "completed", project_id: "a", failed_items: 2 },
      { id: "j1", job_type: "index_repo", status: "completed", project_id: "a", failed_items: 5 },
      { id: "j0", job_type: "reindex_repo", status: "completed", project_id: "b", failed_items: 1 },
    ]);

    expect(byProject.get("a")?.id).toBe("j2");
    expect(byProject.get("b")?.id).toBe("j0");
  });

  it("keeps the jitter inside a fifth of the interval and never under the floor", () => {
    expect(jitterFoldUnindexedInterval(900_000, () => 0)).toBe(720_000);
    expect(jitterFoldUnindexedInterval(900_000, () => 1)).toBe(1_080_000);
    expect(jitterFoldUnindexedInterval(900_000, () => 0.5)).toBe(900_000);
    expect(jitterFoldUnindexedInterval(60_000, () => 0)).toBe(60_000);
  });
});

describe("the scheduler's skip rules", () => {
  beforeEach(() => {
    resetFoldUnindexedSchedulerForTests();
    delete process.env.PLAYER_ONE_FOLD_HEALTH_SWEEP_MINUTES;
  });

  afterEach(() => {
    resetFoldUnindexedSchedulerForTests();
    delete process.env.PLAYER_ONE_FOLD_HEALTH_SWEEP_MINUTES;
  });

  it("defaults to fifteen minutes and lets an operator lengthen or disable it", () => {
    expect(resolveFoldUnindexedSweepIntervalMs()).toBe(900_000);
    process.env.PLAYER_ONE_FOLD_HEALTH_SWEEP_MINUTES = "60";
    expect(resolveFoldUnindexedSweepIntervalMs()).toBe(3_600_000);
    process.env.PLAYER_ONE_FOLD_HEALTH_SWEEP_MINUTES = "0";
    expect(resolveFoldUnindexedSweepIntervalMs()).toBeNull();
    // A typo must not become a hot loop.
    process.env.PLAYER_ONE_FOLD_HEALTH_SWEEP_MINUTES = "0.01";
    expect(resolveFoldUnindexedSweepIntervalMs()).toBe(60_000);
  });

  it("runs nothing at all when the operator has turned the sweep off", async () => {
    process.env.PLAYER_ONE_FOLD_HEALTH_SWEEP_MINUTES = "0";
    const calls: Calls = [];
    sweepTargets.mockResolvedValue([target("a", clientWithReport(calls))]);

    expect(await maybeRunFoldUnindexedSweep(noNotices)).toMatchObject({ ran: false, reason: "disabled" });
    expect(sweepTargets).not.toHaveBeenCalled();
  });

  it("skips a pass while one is already in flight", async () => {
    const calls: Calls = [];
    let release: () => void = () => {};
    sweepTargets.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return [target("a", clientWithReport(calls))];
    });

    const first = maybeRunFoldUnindexedSweep(noNotices);
    const second = await maybeRunFoldUnindexedSweep(noNotices);
    expect(second).toMatchObject({ ran: false, reason: "in_flight" });

    release();
    expect((await first).ran).toBe(true);
  });

  it("stays quiet for a whole interval after a pass that threw", async () => {
    let now = 1_000_000;
    const deps = { ...noNotices, now: () => now };
    sweepTargets.mockRejectedValueOnce(new Error("fold is down"));
    await expect(maybeRunFoldUnindexedSweep(deps)).rejects.toThrow(/fold is down/u);

    const calls: Calls = [];
    sweepTargets.mockResolvedValue([target("a", clientWithReport(calls))]);
    now += 600_000; // ten minutes: still inside the fifteen-minute interval
    expect(await maybeRunFoldUnindexedSweep(deps)).toMatchObject({ ran: false, reason: "recent_failure" });

    now += 400_000; // past it
    expect((await maybeRunFoldUnindexedSweep(deps)).ran).toBe(true);
  });
});
