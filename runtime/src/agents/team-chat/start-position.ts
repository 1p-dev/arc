/**
 * The agent a `teammate` start is for when it gives a label and names no
 * agent. A label is a position (private-repo
 * `1p/plans/arc/sections/02-the-tree.md`, "Positions"), unique only within its
 * agent's store, so a replacement placed on another agent would make a second
 * session with the label instead of taking the position over. When a session
 * below the starter holds the label, and the starter may start that session's
 * agent in this project, the start is for that agent, and the take-over then
 * runs as for a named start (`label-takeover.ts`). Otherwise the start goes on
 * as it would: placed. A start that names another agent is not changed here:
 * the take-over itself finds the holder in the other agent's store and passes
 * the position across (Frank, 2026-11-17: a manager may put someone else in it).
 */

import { formatErrorMessage } from "../../infra/errors.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { resolveSubagentReach } from "../subagent-reach.js";
import { jsonResult } from "../tools/common.js";
import type { TeamChatRuntimeDeps } from "./runtime-thread.js";
import type { AgentChatRuntimeOptions, AgentChatToolContext } from "./target.js";

type Refused = { ok: false; result: ReturnType<typeof jsonResult> };

function refuse(error: string): Refused {
  return { ok: false, result: jsonResult({ status: "error", error }) };
}

export function resolveStartPosition(params: {
  args: Record<string, unknown>;
  context: AgentChatToolContext;
  deps: TeamChatRuntimeDeps;
  options: AgentChatRuntimeOptions;
}): { ok: true; agentId?: string } | Refused {
  const { args, context, deps, options } = params;
  const label = typeof args.label === "string" ? args.label.trim() : "";
  const namesAgent = typeof args.agentId === "string" && args.agentId.trim() !== "";
  if (!label || namesAgent) {
    return { ok: true };
  }
  let holder: string | undefined;
  try {
    holder = deps.labelTakeover.positionAgent({
      cfg: context.cfg,
      label,
      callerSessionKey: context.requesterSessionKey,
      // The take-over's own reach (`createTeamChatSession`): a narrowed starter takes no position.
      reach: resolveSubagentReach({
        sessionKey: context.requesterSessionKey,
        sandboxed: options.sandboxed,
        runId: options.runId,
        senderIsOwner: options.senderIsOwner,
      }),
    });
    if (holder) {
      // An agent the starter cannot start here (removed, a coding harness's,
      // another project's) holds no position it can fill.
      const project = deps.resolveAgentProjectScope({
        cfg: context.cfg,
        requesterSessionKey: context.requesterSessionKey,
        requesterAgentId: context.requesterAgentId,
      });
      if (!project.agentIds.has(normalizeAgentId(holder))) {
        holder = undefined;
      }
    }
  } catch (error) {
    // A store that cannot be read never reads as "label free".
    return refuse(
      `Who holds the label ${label} could not be read (${formatErrorMessage(error)}). No session was created; try again.`,
    );
  }
  if (holder && args.among != null) {
    return refuse(
      `A session of ${holder} below you holds the label ${label}, so this start takes its position as ${holder}: leave among out, or choose another label. No session was created.`,
    );
  }
  return { ok: true, ...(holder ? { agentId: holder } : {}) };
}
