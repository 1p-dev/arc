// oc_subagent_runs -- read-only agent tool exposing the subagent run registry
// (the same set the runtime uses for descendant-wait / announce gating; see
// runtime/src/agents/subagent-registry.ts). Lets an agent or the heal flow see
// records that never recorded completion (endedAt unset) and may be wedging a
// finaliser that waits on "active descendants" -- e.g. an isolated cron run that
// times out every fire because a stale descendant from a prior run still counts
// as active.
//
// The registry lives at <state>/subagents/runs.json as { version, runs:
// Record<runId, record> }. A record is "active" while endedAt is unset. A
// never-ended record far older than a normal run belongs to a dead process; the
// runtime's 60s sweeper self-heals these (marks them ended once they pass the
// max-run-lifetime cap), so this surface should trend to empty rather than
// accumulate.

import * as fs from "node:fs";
import { playerOneStatePath as statePath } from "../../canon/paths.js";

const SubagentRunsInput = {
  type: "object",
  properties: {
    requesterSessionKey: {
      type: "string",
      description:
        "Optional filter: only return runs whose requesterSessionKey matches (e.g. agent:main:cron:<jobId>).",
    },
    includeEnded: {
      type: "boolean",
      description: "Include already-ended records too (default false: active records only).",
    },
  },
} as const;

// A never-ended run older than this is almost certainly stuck/abandoned: it is
// far above any normal agent turn but below the runtime's 24h reap cap.
const LIKELY_STUCK_AGE_MS = 60 * 60_000; // 1 hour

interface SubagentRunRecord {
  runId?: string;
  requesterSessionKey?: string;
  childSessionKey?: string;
  task?: string;
  createdAt?: number;
  startedAt?: number;
  endedAt?: number;
}

function readSubagentRuns(): SubagentRunRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath("subagents", "runs.json"), "utf-8")) as unknown;
    const runs = (parsed as { runs?: unknown })?.runs;
    if (!runs || typeof runs !== "object") {
      return [];
    }
    return Object.values(runs as Record<string, SubagentRunRecord>).filter(
      (r): r is SubagentRunRecord => !!r && typeof r === "object",
    );
  } catch {
    return [];
  }
}

export function createSubagentRunsTool() {
  return {
    name: "oc_subagent_runs",
    label: "Subagent runs",
    description:
      "List records in the subagent run registry (subagents/runs.json). Read-only. Use it to find descendant " +
      "runs that never recorded completion (endedAt unset) and may be wedging a finaliser that waits on 'active " +
      "descendants' -- the classic symptom is an isolated cron job that times out on every fire while delivering " +
      "nothing, because a stale descendant left by an earlier run still counts as active. Each entry has runId, " +
      "requesterSessionKey, childSessionKey, startedAt, ageMs, and ended. Interpretation: an entry with ended=false " +
      "whose ageMs far exceeds a normal turn (>~1h) is almost certainly an abandoned orphan from a prior process; " +
      "the gateway's sweeper reaps these past a 24h cap, so a healthy registry trends to empty. Filter by " +
      "requesterSessionKey (e.g. agent:main:cron:<jobId>) to scope to one job's descendants.",
    parameters: SubagentRunsInput,
    // eslint-disable-next-line @typescript-eslint/require-await
    async execute(_id: string, params: Record<string, unknown>) {
      const filterKey = typeof params?.requesterSessionKey === "string" ? params.requesterSessionKey.trim() : "";
      const includeEnded = params?.includeEnded === true;
      const now = Date.now();

      let runs = readSubagentRuns();
      if (filterKey) {
        runs = runs.filter((r) => r.requesterSessionKey === filterKey);
      }
      if (!includeEnded) {
        runs = runs.filter((r) => typeof r.endedAt !== "number");
      }

      const entries = runs
        .map((r) => {
          const start = typeof r.startedAt === "number" ? r.startedAt : r.createdAt;
          const ageMs = typeof start === "number" && Number.isFinite(start) ? now - start : null;
          return {
            runId: r.runId,
            requesterSessionKey: r.requesterSessionKey,
            childSessionKey: r.childSessionKey,
            task: r.task,
            startedAt: start ?? null,
            ageMs,
            ended: typeof r.endedAt === "number",
            likelyStuck: typeof r.endedAt !== "number" && ageMs !== null && ageMs > LIKELY_STUCK_AGE_MS,
          };
        })
        .toSorted((a, b) => (b.ageMs ?? 0) - (a.ageMs ?? 0));

      const likelyStuck = entries.filter((e) => e.likelyStuck).length;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                count: entries.length,
                likelyStuck,
                note:
                  likelyStuck > 0
                    ? "One or more never-ended records far exceed a normal run age -- likely orphans from a prior process wedging descendant-wait gating. The sweeper reaps these past a 24h cap."
                    : undefined,
                runs: entries,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  };
}
