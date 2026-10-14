// oc_active_runs -- read-only agent tool exposing the runtime's in-flight run
// set (the same set used for gateway-restart detection; see
// player-one/src/gateway/active-runs.ts). Lets an agent diagnose a hung chat or
// confirm whether a runtime restart left a run abandoned.
//
// The set lives in a small JSON file in the state dir, written on run start and
// cleared on run end. Each entry records the runtime process `instanceId` that
// started it, so more than one distinct instanceId means the runtime restarted
// while runs were in flight -- entries with an older instanceId belong to a dead
// process and will surface a `gateway-restart` system entry on that session's
// next turn.

import * as fs from "node:fs";
import { playerOneStatePath as statePath } from "../../canon/paths.js";

const ActiveRunsInput = {
  type: "object",
  properties: {
    sessionKey: {
      type: "string",
      description: "Optional filter: only return in-flight runs for this session key.",
    },
  },
} as const;

interface ActiveRun {
  sessionKey: string;
  runId: string;
  instanceId: string;
  startedAt: number;
}

function readActiveRuns(): ActiveRun[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath("active-runs.json"), "utf-8")) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (r): r is ActiveRun =>
        !!r &&
        typeof r === "object" &&
        typeof (r as ActiveRun).sessionKey === "string" &&
        typeof (r as ActiveRun).runId === "string" &&
        typeof (r as ActiveRun).instanceId === "string",
    );
  } catch {
    return [];
  }
}

export function createActiveRunsTool() {
  return {
    name: "oc_active_runs",
    label: "Active runs",
    description:
      "List the agent runs the gateway currently tracks as in-flight. Read-only. Use it to diagnose a hung chat " +
      "or confirm whether a gateway restart abandoned a run. Each entry has sessionKey, runId, the gateway " +
      "process instanceId that started it, and ageMs (how long it has been 'active'). Interpretation: more than " +
      "one distinct instanceId means the gateway restarted while runs were in flight -- entries with an older " +
      "instanceId belong to a dead process and will surface a `gateway-restart` notice on that session's next " +
      "turn. An entry whose ageMs far exceeds a normal turn is likely stuck/abandoned.",
    parameters: ActiveRunsInput,
    // eslint-disable-next-line @typescript-eslint/require-await
    async execute(_id: string, params: Record<string, unknown>) {
      const filterKey = typeof params?.sessionKey === "string" ? params.sessionKey.trim() : "";
      const now = Date.now();
      let runs = readActiveRuns();
      if (filterKey) {
        runs = runs.filter((r) => r.sessionKey === filterKey);
      }
      const distinctInstances = [...new Set(runs.map((r) => r.instanceId))];
      const entries = runs
        .map((r) => ({
          sessionKey: r.sessionKey,
          runId: r.runId,
          instanceId: r.instanceId,
          startedAt: r.startedAt,
          ageMs: Number.isFinite(r.startedAt) ? now - r.startedAt : null,
        }))
        .toSorted((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                count: entries.length,
                distinctInstances: distinctInstances.length,
                note:
                  distinctInstances.length > 1
                    ? "Multiple gateway instances present -- a restart left abandoned runs; older-instance entries surface a gateway-restart notice on the session's next turn."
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
