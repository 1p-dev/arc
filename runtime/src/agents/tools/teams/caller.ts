/**
 * Who is calling a team tool, read from the run's trusted context and never
 * from the tool's arguments: the agent's id as member rows key it, whether it
 * is the main agent, the chat's project and whether the run is sandboxed.
 *
 * The main agent is the literal `main`, as `agents_list` reads it, never
 * `resolveDefaultAgentId`: that answers the alphabetically first agent when no
 * entry is marked default. A run that names no agent is no one, never `main`.
 *
 * Read when the tool runs, not when it is built: `project_current` can move the
 * chat to another project between two calls of one run.
 */

import { getSessionProjectId } from "../../../projects/store.js";
import { DEFAULT_AGENT_ID } from "../../../routing/session-key.js";
import { parseAgentSessionKey } from "../../../sessions/session-key-utils.js";
import { teamAgentKey } from "../../../teams/validate.js";

/** What the core install hands a team tool from the run's context. */
export type TeamToolContext = {
  agentId?: string;
  sessionKey?: string;
  sandboxed?: boolean;
  /** The channel the turn's replies go to: a team is drawn only in the web chat. */
  messageChannel?: string;
};

export type TeamCaller = {
  /** The caller's agent id, lower-cased as member rows are keyed; null when the run names none. */
  agentKey: string | null;
  isMain: boolean;
  /** The chat's project; the Default Project for a chat with no project row. */
  projectId: string;
  sandboxed: boolean;
};

export function resolveTeamCaller(ctx: TeamToolContext): TeamCaller {
  const named = ctx.agentId?.trim() || parseAgentSessionKey(ctx.sessionKey)?.agentId || "";
  const agentKey = teamAgentKey(named);
  return {
    agentKey,
    isMain: agentKey === DEFAULT_AGENT_ID,
    projectId: getSessionProjectId(ctx.sessionKey ?? ""),
    sandboxed: ctx.sandboxed === true,
  };
}
