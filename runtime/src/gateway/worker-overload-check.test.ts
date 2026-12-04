import { describe, expect, it, vi } from "vitest";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import {
  WORKER_OVERLOAD_COMPACTIONS,
  WORKER_OVERLOAD_TASKS,
  WORKER_OVERLOAD_TYPE,
  WORKER_VERY_LARGE_TOKENS,
} from "../agents/worker-overload-check.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { openJournalDb } from "../journal/database.js";
import { countSessionJournalTasks } from "../journal/open-waits.js";
import { checkWorkerOverloadAtRunEnd, type WorkerOverloadCheckDeps } from "./worker-overload-check.js";

/**
 * Proactive run-end nudge to a worker's lead when the worker takes on several jobs
 * or grows very large (T-1202-runtime-flags-stale-waits-and-overloaded-workers):
 * covers both ACP harnesses and embedded workers, fires at most once per threshold,
 * and never flags division leads (role: "manager").
 */

const NOW = Date.UTC(2026, 11, 2, 21, 0, 0);
const LEAD = "agent:arc-manager:subagent:lead";
const ROOT = "agent:main:aa:root";
const HARNESS = "agent:agy-pc:acp:w1";
const EMBEDDED = "agent:general:subagent:a2a-w2";

function makeDeps(params: {
  rows: Record<string, SessionEntry | undefined>;
  tasks?: Record<string, number>;
  trashed?: ReadonlySet<string>;
}) {
  const delivered: DeliverSessionInputParams[] = [];
  const rows = { ...params.rows };
  const deps: WorkerOverloadCheckDeps = {
    now: () => NOW,
    readRow: (key) => rows[key],
    isTrashed: (key) => params.trashed?.has(key) ?? false,
    countTasks: (key) => params.tasks?.[key] ?? 0,
    deliver: vi.fn(async (input: DeliverSessionInputParams) => {
      delivered.push(input);
    }),
    markNudged: vi.fn(async (sessionKey, patch) => {
      const existing = rows[sessionKey];
      if (existing) {
        rows[sessionKey] = {
          ...existing,
          workerOverloadNudged: { ...existing.workerOverloadNudged, ...patch },
        };
      }
    }),
  };
  return { deps, delivered, rows };
}

const LEAD_ROW = {
  sessionId: "s-lead",
  updatedAt: NOW,
  label: "arc:lead",
  role: "manager",
  spawnedBy: ROOT,
  rootSessionKey: ROOT,
} as SessionEntry;

describe("checkWorkerOverloadAtRunEnd", () => {
  it("nudges the lead once when a worker reaches 3 distinct journal tasks", async () => {
    expect(WORKER_OVERLOAD_TASKS).toBe(3);
    const { deps, delivered } = makeDeps({
      rows: {
        [LEAD]: LEAD_ROW,
        [HARNESS]: {
          sessionId: "s-h1",
          updatedAt: NOW,
          label: "coder-1",
          role: "worker",
          spawnedBy: LEAD,
          harnessContextFill: { used: 110_000, size: 1_000_000, at: NOW, turns: 3 },
        } as SessionEntry,
      },
      tasks: { [HARNESS]: 3 },
    });

    const first = await checkWorkerOverloadAtRunEnd({ sessionKey: HARNESS, row: deps.readRow(HARNESS)! }, deps);
    expect(first.nudged).toBe(true);
    expect(first.reasons).toEqual(["tasks"]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.sessionKey).toBe(LEAD);
    expect(delivered[0]?.input.kind).toBe("system");
    if (delivered[0]?.input.kind === "system") {
      expect(delivered[0].input.type).toBe(WORKER_OVERLOAD_TYPE);
      expect(delivered[0].input.text).toContain("3 open tasks");
    }

    // Second run end at 4 tasks: already nudged for tasks, does not spam.
    const second = await checkWorkerOverloadAtRunEnd({ sessionKey: HARNESS, row: deps.readRow(HARNESS)! }, deps);
    expect(second.nudged).toBe(false);
    expect(delivered).toHaveLength(1);
  });

  it("nudges the lead once when a harness or embedded worker grows very large (350k tokens, 80% window, or 2 compactions)", async () => {
    expect(WORKER_VERY_LARGE_TOKENS).toBe(350_000);
    expect(WORKER_OVERLOAD_COMPACTIONS).toBe(2);
    const { deps, delivered } = makeDeps({
      rows: {
        [LEAD]: LEAD_ROW,
        [HARNESS]: {
          sessionId: "s-h1",
          updatedAt: NOW,
          label: "big-coder",
          role: "worker",
          spawnedBy: LEAD,
          harnessContextFill: { used: 360_000, size: 1_000_000, at: NOW, turns: 4 },
        } as SessionEntry,
        [EMBEDDED]: {
          sessionId: "s-e1",
          updatedAt: NOW,
          label: "big-embedded",
          role: "worker",
          spawnedBy: LEAD,
          totalTokens: 170_000,
          totalTokensFresh: true,
          contextTokens: 200_000,
          compactionCount: 0,
        } as SessionEntry,
      },
      tasks: { [HARNESS]: 1, [EMBEDDED]: 1 },
    });

    const hResult = await checkWorkerOverloadAtRunEnd({ sessionKey: HARNESS, row: deps.readRow(HARNESS)! }, deps);
    expect(hResult.nudged).toBe(true);
    expect(hResult.reasons).toEqual(["size"]);
    expect(delivered[0]?.input.text).toContain("360k");

    const eResult = await checkWorkerOverloadAtRunEnd({ sessionKey: EMBEDDED, row: deps.readRow(EMBEDDED)! }, deps);
    expect(eResult.nudged).toBe(true);
    expect(eResult.reasons).toEqual(["size"]);
    expect(delivered[1]?.input.text).toContain("85%");

    // Repeated run ends do not re-nudge
    expect((await checkWorkerOverloadAtRunEnd({ sessionKey: HARNESS, row: deps.readRow(HARNESS)! }, deps)).nudged).toBe(
      false,
    );
    expect(
      (await checkWorkerOverloadAtRunEnd({ sessionKey: EMBEDDED, row: deps.readRow(EMBEDDED)! }, deps)).nudged,
    ).toBe(false);
  });

  it("ignores stale embedded totalTokens when totalTokensFresh is false, but still triggers on 2 compactions", async () => {
    const { deps, delivered } = makeDeps({
      rows: {
        [LEAD]: LEAD_ROW,
        [EMBEDDED]: {
          sessionId: "s-e2",
          updatedAt: NOW,
          role: "worker",
          spawnedBy: LEAD,
          totalTokens: 420_000,
          totalTokensFresh: false,
          contextTokens: 200_000,
          compactionCount: 0,
        } as SessionEntry,
      },
      tasks: { [EMBEDDED]: 1 },
    });

    expect(
      (await checkWorkerOverloadAtRunEnd({ sessionKey: EMBEDDED, row: deps.readRow(EMBEDDED)! }, deps)).nudged,
    ).toBe(false);

    deps.readRow(EMBEDDED)!.compactionCount = 2;
    const compacted = await checkWorkerOverloadAtRunEnd({ sessionKey: EMBEDDED, row: deps.readRow(EMBEDDED)! }, deps);
    expect(compacted.nudged).toBe(true);
    expect(delivered[0]?.input.text).toContain("2 compactions");
  });

  it("never flags division leads (role: manager) or workers with a halted/missing lead", async () => {
    const { deps, delivered } = makeDeps({
      rows: {
        [ROOT]: { sessionId: "s-root", updatedAt: NOW } as SessionEntry,
        [LEAD]: {
          ...LEAD_ROW,
          totalTokens: 450_000,
          totalTokensFresh: true,
          compactionCount: 5,
        } as SessionEntry,
      },
      tasks: { [LEAD]: 25 },
    });

    const leadCheck = await checkWorkerOverloadAtRunEnd({ sessionKey: LEAD, row: deps.readRow(LEAD)! }, deps);
    expect(leadCheck.nudged).toBe(false);
    expect(delivered).toHaveLength(0);
  });

  it("does not nudge a worker with 5 journal tasks ever when only 1 is open", async () => {
    const db = openJournalDb(":memory:");
    try {
      const insert = db.prepare(
        `INSERT INTO journal_entries
           (at, who, session_key, manager_key, root_key, status, task_id, project, note, runtime)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      );
      insert.run(NOW - 60_000, "coder-1", HARNESS, LEAD, ROOT, "active", "T-1", "p1", "start");
      insert.run(NOW - 50_000, "coder-1", HARNESS, LEAD, ROOT, "completed", "T-1", "p1", "done");
      insert.run(NOW - 45_000, "coder-1", HARNESS, LEAD, ROOT, "active", "T-2", "p1", "start");
      insert.run(NOW - 40_000, "coder-1", HARNESS, LEAD, ROOT, "stopped", "T-2", "p1", "stopped");
      insert.run(NOW - 35_000, "coder-1", HARNESS, LEAD, ROOT, "active", "T-3", "p1", "start");
      insert.run(NOW - 30_000, "coder-1", HARNESS, LEAD, ROOT, "failed", "T-3", "p1", "failed");
      insert.run(NOW - 25_000, "coder-1", HARNESS, LEAD, ROOT, "waiting", "T-4", "p1", "wait");
      insert.run(NOW - 20_000, "arc:lead", LEAD, ROOT, ROOT, "completed", "T-4", "p1", "closed by lead");
      insert.run(NOW - 10_000, "coder-1", HARNESS, LEAD, ROOT, "active", "T-5", "p1", "only open task");

      const { deps, delivered } = makeDeps({
        rows: {
          [LEAD]: LEAD_ROW,
          [HARNESS]: {
            sessionId: "s-h1",
            updatedAt: NOW,
            label: "coder-1",
            role: "worker",
            spawnedBy: LEAD,
            harnessContextFill: { used: 110_000, size: 1_000_000, at: NOW, turns: 5 },
          } as SessionEntry,
        },
      });
      deps.countTasks = (key) => countSessionJournalTasks(db, key);

      const res = await checkWorkerOverloadAtRunEnd({ sessionKey: HARNESS, row: deps.readRow(HARNESS)! }, deps);
      expect(res.nudged).toBe(false);
      expect(delivered).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
