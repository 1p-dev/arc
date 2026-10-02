/**
 * Flow enumeration helper.
 *
 * Walks every registered workspace's `flows/<name>/FLOW.md`, parses
 * each file and reports declared trigger blocks without registering them.
 * Used by:
 *   - the `flowdown.listFlows` runtime method (the Library tab UI)
 *   - the `list_flows` agent tool
 *
 * Unlike `flowSearch.ts`, this does NOT cache or stem -- it returns
 * everything every call. Operators land on the library page rarely
 * enough that the cost is noise, and it's essential that deletes and
 * edits show up without a 60 s TTL lag.
 */

import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { yieldTurnIfDue } from "../shared/event-loop-turns.js";
import { workspaceList } from "../workspaces/manager.js";
import { parseFlow } from "./lib/parser.js";
import { DEFAULT_FLOW_SHAPE, type FlowShape } from "./lib/types.js";
import { buildFlowTriggerSubscriptions, type FlowTriggerSubscription } from "./store/trigger-registry.js";

// ---------------------------------------------------------------------------
// Public shape
// ---------------------------------------------------------------------------

export interface FlowTriggerSummary {
  subscriptionId: string;
  type: string; // cron | poller | event | webhook | manual | ...
  state: "active" | "draft" | "disabled";
  declaration: Record<string, unknown>;
  registeredAt: number;
  lastFiredAt?: number;
  lastRunId?: string;
  lastError?: string;
  fireCount: number;
  /** For cron subs only: next scheduled fire as ms-since-epoch. */
  nextFireAt: number | null;
}

export interface FlowStepSummary {
  name: string;
  runFlows: string[];
  runSkills: string[];
  runJobs: string[];
  hasWait: boolean;
  hasAskOperator: boolean;
}

export interface FlowSummary {
  name: string;
  description: string;
  /** v6 shape declared in the FLOW.md `## Shape` section (default state-machine). */
  shape: FlowShape;
  path: string;
  workspaceId: string;
  workspaceName: string;
  stepCount: number;
  steps: FlowStepSummary[];
  triggers: FlowTriggerSubscription[];
  /** Declared in file but NOT matched to a live subscription. */
  unregisteredTriggerCount: number;
  /** mtime of the FLOW.md file in epoch ms. Drives the Library "latest first" sort. */
  modifiedAt: number;
  parseError?: string;
}

// ---------------------------------------------------------------------------
// Disk walk
// ---------------------------------------------------------------------------

function walkFlowFiles(flowsDir: string): string[] {
  const out: string[] = [];
  function visit(dir: string) {
    let entries: nodeFs.Dirent[];
    try {
      entries = nodeFs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = nodePath.join(dir, e.name);
      if (e.isFile() && e.name === "FLOW.md") {
        out.push(full);
      } else if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "scripts") {
        visit(full);
      }
    }
  }
  visit(flowsDir);
  return out;
}

// ---------------------------------------------------------------------------
// Enumeration
// ---------------------------------------------------------------------------

export async function listFlows(
  params: {
    workspaceId?: string;
    /** Internal lifecycle path: include tombstoned declarations so an explicit
     * re-registration can revive them. Operator-facing lists leave this false. */
    includeUnregisteredTriggers?: boolean;
  } = {},
): Promise<FlowSummary[]> {
  const workspaces = await workspaceList();
  const out: FlowSummary[] = [];

  for (const ws of workspaces) {
    // Every folder is listed and every flow read and parsed synchronously: on
    // an instance with hundreds of Workspaces that is longer than the gateway
    // may stop for, so the walk gives the event loop its turns.
    await yieldTurnIfDue();
    if (!ws.localPath) {
      continue;
    }
    if (params.workspaceId && ws.id !== params.workspaceId) {
      continue;
    }

    const flowsDir = nodePath.join(ws.localPath, "flows");
    if (!nodeFs.existsSync(flowsDir)) {
      continue;
    }

    const wsName = (ws as { name?: string }).name || ws.id;

    for (const flowPath of walkFlowFiles(flowsDir)) {
      await yieldTurnIfDue();
      // stat once so we can surface mtime AND pass it to the trigger builder.
      // Falls back to 0 if stat fails -- those flows sort to the bottom.
      let modifiedAt = 0;
      try {
        modifiedAt = nodeFs.statSync(flowPath).mtimeMs;
      } catch {
        // ignore -- modifiedAt stays 0
      }

      try {
        const content = nodeFs.readFileSync(flowPath, "utf-8");
        const parsed = parseFlow(content, nodePath.basename(flowPath));
        if (!parsed.name) {
          continue;
        }

        const triggerCandidates = buildFlowTriggerSubscriptions({
          workspaceId: ws.id,
          flowName: parsed.name,
          flowPath,
          triggerText: parsed.trigger ?? "",
          declarations: parsed.triggers,
          modifiedAt,
        });
        const registeredTriggers = triggerCandidates.filter((trigger) => trigger.state !== "unregistered");
        const triggers = params.includeUnregisteredTriggers ? triggerCandidates : registeredTriggers;

        out.push({
          name: parsed.name,
          description: parsed.description ?? "",
          shape: parsed.shape ?? DEFAULT_FLOW_SHAPE,
          path: flowPath,
          workspaceId: ws.id,
          workspaceName: wsName,
          stepCount: parsed.steps.length,
          steps: parsed.steps.map((s) => ({
            name: s.name,
            runFlows: s.keywords.RUN_FLOW.map((k) => k.target ?? "").filter(Boolean),
            runSkills: s.keywords.RUN_SKILL.map((k) => k.target ?? "").filter(Boolean),
            runJobs: s.keywords.RUN_JOB.map((k) => (k.text ?? "").replace(/^\*?\*?RUN\s+JOB:?\s*/i, "").trim()).filter(
              Boolean,
            ),
            hasWait: s.keywords.WAIT.length > 0,
            hasAskOperator: s.keywords.ASK_OPERATOR.length > 0,
          })),
          triggers,
          unregisteredTriggerCount: triggerCandidates.length - registeredTriggers.length,
          modifiedAt,
        });
      } catch (err) {
        out.push({
          name: nodePath.basename(nodePath.dirname(flowPath)) || "(unnamed)",
          description: "",
          shape: DEFAULT_FLOW_SHAPE,
          path: flowPath,
          workspaceId: ws.id,
          workspaceName: wsName,
          stepCount: 0,
          steps: [],
          triggers: [],
          unregisteredTriggerCount: 0,
          modifiedAt,
          parseError: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // Sort: most-recently-modified first. Workspace + name are tiebreakers
  // for the (rare) case of identical mtimes so the order stays stable.
  out.sort((a, b) => {
    if (a.modifiedAt !== b.modifiedAt) {
      return b.modifiedAt - a.modifiedAt;
    }
    if (a.workspaceName !== b.workspaceName) {
      return a.workspaceName.localeCompare(b.workspaceName);
    }
    return a.name.localeCompare(b.name);
  });

  return out;
}

/**
 * Every trigger subscription across the flows a workspace can see.
 *
 * Moved here from `plugin/src/flowTriggerRuntime.ts` by chunk 18. It is a
 * flat-map over `listFlows` and needs nothing else that file has, so it was the
 * single edge holding `vault-reference-sources.ts` in the plugin. It lives
 * beside the function it wraps; `flowTriggerRuntime.ts` re-exports it so its own
 * call sites and the eight other plugin importers are unchanged.
 */
export async function getAllFlowTriggerSubscriptions(
  params: { workspaceId?: string } = {},
): Promise<FlowTriggerSubscription[]> {
  const flows = await listFlows({ workspaceId: params.workspaceId });
  return flows.flatMap((flow) => flow.triggers);
}
