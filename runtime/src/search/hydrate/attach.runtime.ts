/**
 * The tool attach of the hydrated context_search
 * (private-repo/1p/plans/hydrated-context-search/sections/01-the-call.md,
 * "The tool attaches tools"): the names the plan chose go through exactly the
 * gates `tools_load` applies, and what clears them is loaded into the session.
 *
 * The gates are `tools-load-gate.ts`'s, the same functions `tools_load` calls:
 * alias resolution, the hard exclusions, the agent's allowlist (null is an
 * agent with no policy) and the owner-only names. An owner-only tool for a run
 * without owner authority is a terminal refusal with its reason, never
 * persisted. The load is `loadTools`, the store write `tools_load` makes. The
 * live run takes the tools in when the search's result lands, as it does for
 * `tools_load`'s: the result carries the names this load added (and, apart,
 * those the session had already loaded), which the live attach reads
 * (`agents/pi-embedded-runner/live-tool-attach.ts`).
 *
 * A candidate that is a toolset id attaches the toolset's tools, each through
 * the same gates. The result says what attached, one line each, and what was
 * refused, with the reason. A `*.runtime.ts` boundary, loaded only when a
 * hydrated search runs.
 */

import { teammateToolOfSession } from "../../agents/team-chat/reply-tool.js";
import {
  agentToolDescription,
  agentToolExists,
  agentToolIsOwnerOnly,
  readAgentToolLoadCeiling,
} from "../../agents/tools/policy/mcp-tools.js";
import { loadTools } from "../../agents/tools/policy/session-loaded-tools.js";
import { resolveSubagentToolDenial } from "../../agents/tools/policy/subagent-policy.js";
import { spareTeammateToolOfToolsets } from "../../agents/tools/policy/teammate-tools.js";
import { gateToolLoad, resolveToolNames, toolLoadRefusals } from "../../agents/tools/policy/tools-load-gate.js";
import { toolSummaryLine } from "../../agents/tools/policy/tools-load.js";
import { getToolset } from "../../agents/tools/registry/toolsets.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AttachedToolLine, RefusedToolLine } from "./render.js";

const log = createSubsystemLogger("context-search");

/** The calling agent and its run. */
export type AttachContext = {
  agentId: string;
  sessionKey?: string;
  /**
   * The run holds owner authority: the flag `tools_load` is registered with
   * (`ctx.senderIsOwner` at the registration site). Absent is not owner.
   */
  senderIsOwner?: boolean;
  /** Active run id for turn-scoped policy reads. */
  runId?: string;
  /** A load into a session other than the caller's (`pins`): refusals speak of that session's runs. */
  forAnotherSession?: boolean;
};

export type AttachResult = {
  attached: AttachedToolLine[];
  refused: RefusedToolLine[];
  /** Of `attached`, the names the session had loaded before this call: live, but not newly added. */
  alreadyPresent: string[];
};

const NO_SESSION = "there is no session to attach tools to.";
const NO_STORED_ENTRY = "the session has no stored entry to attach it to.";

export async function attachTools(ctx: AttachContext, names: readonly string[]): Promise<AttachResult> {
  const { agentId, sessionKey } = ctx;
  if (!sessionKey) {
    return { attached: [], refused: names.map((name) => ({ name, reason: NO_SESSION })), alreadyPresent: [] };
  }

  // A name is a tool, else a toolset whose tools stand in for it, else unknown.
  // The agent's MCP tools are names it can load beside the registry's.
  const resolved = resolveToolNames(names, agentToolExists(agentId));
  const unknown: string[] = [];
  const fromToolsets: string[] = [];
  for (const name of resolved.unknown) {
    const set = getToolset(name);
    if (set) {
      fromToolsets.push(...set.tools);
    } else {
      unknown.push(name);
    }
  }
  const ceiling = await readAgentToolLoadCeiling(agentId, {
    sessionKey,
    senderIsOwner: ctx.senderIsOwner,
    runId: ctx.runId,
  });
  // A toolset naming both teammate tools attaches the one this session takes.
  const spareTeammate = spareTeammateToolOfToolsets(
    fromToolsets,
    resolved.accepted,
    () => teammateToolOfSession({ agentId, sessionKey, allowlist: ceiling }),
    ceiling,
  );
  const fromToolsetsTaken = spareTeammate ? fromToolsets.filter((name) => name !== spareTeammate) : fromToolsets;
  const subagentDenial = resolveSubagentToolDenial(sessionKey);
  const gate = gateToolLoad({
    names: Array.from(new Set([...resolved.accepted, ...fromToolsetsTaken])),
    agentId,
    allowlist: ceiling,
    isOwner: ctx.senderIsOwner === true,
    isOwnerOnly: agentToolIsOwnerOnly(agentId),
    isSubagentDenied: subagentDenial?.isDenied,
  });

  const refusals = toolLoadRefusals(unknown, gate, {
    forAnotherSession: ctx.forAnotherSession,
    subagentDenialReason: subagentDenial ? (name) => subagentDenial.reasonFor([name]) : undefined,
  });
  // A toolset's member the agent may not have is left out, as tools_load
  // leaves it out; a name asked for on its own is not.
  const asked = new Set(resolved.accepted);
  const refused: RefusedToolLine[] = refusals.map(({ name, reason }) => ({
    name,
    reason,
    ...(fromToolsets.includes(name) && !asked.has(name) ? { fromToolset: true as const } : {}),
  }));
  if (refusals.length > 0) {
    log.info(
      `context_search attach refused: ${refusals.map(({ name, code }) => `${name}=${code}`).join(", ")} ` +
        `agent=${agentId} session=${sessionKey} senderIsOwner=${ctx.senderIsOwner ?? "absent"}`,
    );
  }

  const loaded =
    gate.permitted.length > 0
      ? await loadTools(agentId, sessionKey, gate.permitted)
      : { added: [], alreadyPresent: [] };
  const live = new Set([...loaded.added, ...loaded.alreadyPresent]);
  const attached: AttachedToolLine[] = [];
  for (const name of gate.permitted) {
    if (live.has(name)) {
      attached.push({ name, description: toolSummaryLine(agentToolDescription(agentId, name)) ?? "" });
    } else {
      refused.push({ name, reason: NO_STORED_ENTRY });
    }
  }
  const alreadyPresent = loaded.alreadyPresent.filter((name) => gate.permitted.includes(name));
  return { attached, refused, alreadyPresent };
}
