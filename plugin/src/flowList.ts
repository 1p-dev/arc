/**
 * Flow enumeration helper.
 *
 * Walks every registered workspace's `flows/<name>/FLOW.md`, parses
 * each file, and joins the results with the live trigger registry.
 * Used by:
 *   - the `flowdown.listFlows` gateway method (the Library tab UI)
 *   - the `list_flows` agent tool
 *
 * Unlike `flowSearch.ts`, this does NOT cache or stem -- it returns
 * everything every call. Operators land on the library page rarely
 * enough that the cost is noise, and it's essential that deletes and
 * edits show up without a 60 s TTL lag.
 */

import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { parseFlow } from "../../flowdown/lib/parser.js";
import { workspaceList } from "./tools/workspace-manager.js";
import {
  getTriggerRegistry,
  getCronScheduler,
} from "./triggerBoot.js";

// ---------------------------------------------------------------------------
// Public shape
// ---------------------------------------------------------------------------

export interface FlowTriggerSummary {
  subscriptionId: string;
  type: string;           // cron | poller | event | webhook | manual | ...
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
  path: string;
  workspaceId: string;
  workspaceName: string;
  stepCount: number;
  steps: FlowStepSummary[];
  triggers: FlowTriggerSummary[];
  /** Declared in file but NOT matched to a live subscription. */
  unregisteredTriggerCount: number;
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
      if (e.isFile() && e.name === "FLOW.md") out.push(full);
      else if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "scripts") {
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

export async function listFlows(params: {
  workspaceId?: string;
} = {}): Promise<FlowSummary[]> {
  const workspaces = await workspaceList();
  const reg = getTriggerRegistry();
  const cron = getCronScheduler();
  const subs = reg?.listSubscriptions() ?? [];

  const out: FlowSummary[] = [];

  for (const ws of workspaces) {
    if (!ws.localPath) continue;
    if (params.workspaceId && ws.id !== params.workspaceId) continue;

    const flowsDir = nodePath.join(ws.localPath, "flows");
    if (!nodeFs.existsSync(flowsDir)) continue;

    const wsName = (ws as { name?: string }).name || ws.id;

    for (const flowPath of walkFlowFiles(flowsDir)) {
      try {
        const content = nodeFs.readFileSync(flowPath, "utf-8");
        const parsed = parseFlow(content, nodePath.basename(flowPath));
        if (!parsed.name) continue;

        const flowSubs = subs
          .filter((s) => s.flowName === parsed.name && s.workspaceId === ws.id)
          .map<FlowTriggerSummary>((s) => ({
            subscriptionId: s.id,
            type: s.declaration.type,
            state: s.state,
            declaration: s.declaration.raw,
            registeredAt: s.registeredAt,
            lastFiredAt: s.lastFiredAt,
            lastRunId: s.lastRunId,
            lastError: s.lastError,
            fireCount: s.fireCount,
            nextFireAt: s.declaration.type === "cron" ? (cron?.nextFireAt(s.id) ?? null) : null,
          }));

        out.push({
          name: parsed.name,
          description: parsed.description ?? "",
          path: flowPath,
          workspaceId: ws.id,
          workspaceName: wsName,
          stepCount: parsed.steps.length,
          steps: parsed.steps.map((s) => ({
            name: s.name,
            runFlows: s.keywords.RUN_FLOW.map((k) => k.target ?? "").filter(Boolean),
            runSkills: s.keywords.RUN_SKILL.map((k) => k.target ?? "").filter(Boolean),
            runJobs: s.keywords.RUN_JOB
              .map((k) => (k.text ?? "").replace(/^\*?\*?RUN\s+JOB:?\s*/i, "").trim())
              .filter(Boolean),
            hasWait: s.keywords.WAIT.length > 0,
            hasAskOperator: s.keywords.ASK_OPERATOR.length > 0,
          })),
          triggers: flowSubs,
          unregisteredTriggerCount: Math.max(0, parsed.triggers.length - flowSubs.length),
        });
      } catch (err) {
        out.push({
          name: nodePath.basename(nodePath.dirname(flowPath)) || "(unnamed)",
          description: "",
          path: flowPath,
          workspaceId: ws.id,
          workspaceName: wsName,
          stepCount: 0,
          steps: [],
          triggers: [],
          unregisteredTriggerCount: 0,
          parseError: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // Stable sort: name asc within workspace, workspace asc.
  out.sort((a, b) => {
    if (a.workspaceName !== b.workspaceName) return a.workspaceName.localeCompare(b.workspaceName);
    return a.name.localeCompare(b.name);
  });

  return out;
}
