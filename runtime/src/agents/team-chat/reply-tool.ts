/**
 * Which of the two teammate tools a session takes: the one the reply route of
 * an incoming team message names, and the one a toolset that names both
 * loads.
 *
 * `teammate_send` is every agent's messaging tool by default, and the full
 * `teammate` stays the default where a session starts others: the main chat,
 * any chat no other session started, and a manager (Frank, 2026-11-11: "we
 * can prefer teammate send for most cases, and inform via nano-skill or
 * whatever to use teammate for full options"). Who starts others is a fact
 * about the session, not the agent: an arc's manager and its workers are
 * often sessions of one agent, so the choice reads the session's own row (its
 * role, `sessions/session-role.ts`, and whether another session started it).
 * The agent's policy only says which of the two it may hold
 * (tools/policy/teammate-tools.ts): a coding agent holds `teammate_send` in
 * `teammate`'s place, and an agent of the main, coordinator or worker group
 * holds both.
 *
 * A session that has already loaded one of the two keeps that one, so nothing
 * here makes it load the other beside it.
 *
 * The route names what the session holds, so a session that holds neither is
 * given the one it takes before the run its message wakes (`giveTeamChatReplyTool`,
 * called by the delivery service). Without that the route only predicted: the
 * model loaded the tool its standing text names (`teammate_send`, for every
 * agent) and copied the call shape from the route (`teammate(action="send")`),
 * and a placed manager's first reply was refused with `invalid_argument`
 * (roll 13, 2026-11-11). The load and the route read the same pick,
 * `teammateToolOfSession`, so they cannot differ.
 *
 * The policy is read the way the not-found classifier and the turn visibility
 * read it: synchronously, from the config cached on its sources
 * (tools/policy/allowlist.ts). Any failure to read keeps `teammate`, the
 * wording every agent had before.
 */

import { SessionStore } from "../../config/sessions.js";
import { resolveDefaultSessionStorePath } from "../../config/sessions/paths.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { leadKeyOf } from "../../sessions/session-lineage.js";
import { isManagerRole } from "../../sessions/session-role.js";
import { isTeamChatJobTask, type TeamChatRecord, type TeamChatReplyTool } from "../../sessions/team-chat.js";
import { readAgentToolAllowlistSync, readAgentToolPolicySync } from "../tools/policy/allowlist.js";
import { loadTools } from "../tools/policy/session-loaded-tools.js";
import {
  holdsTeammateSendInstead,
  TEAMMATE_SEND_TOOL_NAME,
  TEAMMATE_TOOL_NAME,
} from "../tools/policy/teammate-tools.js";

type SessionPlace = Pick<SessionEntry, "role" | "reportsTo" | "spawnedBy" | "parentSessionKey" | "loadedTools">;

/** Whether a session starts others by default: a manager, or a chat with no session above it. */
export function sessionStartsTeammates(entry: SessionPlace | null | undefined): boolean {
  if (!entry) {
    return true;
  }
  return isManagerRole(entry.role) || !leadKeyOf(entry);
}

/**
 * The pure rule: what the agent may hold, then what the session has loaded,
 * then where it sits. A null allowlist is an agent with no policy, which holds
 * both.
 */
export function chooseTeammateTool(params: {
  holdsSendInstead: boolean;
  allowlist: ReadonlySet<string> | null;
  entry: SessionPlace | null | undefined;
}): TeamChatReplyTool {
  const { allowlist, entry } = params;
  if (params.holdsSendInstead) {
    return TEAMMATE_SEND_TOOL_NAME;
  }
  const holdsSend = !allowlist || allowlist.has(TEAMMATE_SEND_TOOL_NAME);
  const holdsTeammate = !allowlist || allowlist.has(TEAMMATE_TOOL_NAME);
  if (!holdsSend) {
    return TEAMMATE_TOOL_NAME;
  }
  if (!holdsTeammate) {
    return TEAMMATE_SEND_TOOL_NAME;
  }
  const loaded = entry?.loadedTools ?? [];
  if (loaded.includes(TEAMMATE_TOOL_NAME)) {
    return TEAMMATE_TOOL_NAME;
  }
  if (loaded.includes(TEAMMATE_SEND_TOOL_NAME)) {
    return TEAMMATE_SEND_TOOL_NAME;
  }
  return sessionStartsTeammates(entry) ? TEAMMATE_TOOL_NAME : TEAMMATE_SEND_TOOL_NAME;
}

/**
 * The teammate tool this session of this agent takes, read from its policy and
 * its own row. A caller that already holds the agent's allowlist (a load,
 * which gates on it) passes it, so the choice and the gate read one ceiling.
 */
export function teammateToolOfSession(params: {
  agentId: string;
  sessionKey?: string;
  allowlist?: ReadonlySet<string> | null;
}): TeamChatReplyTool {
  const { agentId, sessionKey } = params;
  if (!agentId) {
    return TEAMMATE_TOOL_NAME;
  }
  try {
    const entry = sessionKey ? SessionStore.get(resolveDefaultSessionStorePath(agentId), sessionKey) : undefined;
    return chooseTeammateTool({
      holdsSendInstead: holdsTeammateSendInstead(readAgentToolPolicySync(agentId)),
      allowlist: params.allowlist !== undefined ? params.allowlist : readAgentToolAllowlistSync(agentId),
      entry,
    });
  } catch {
    return TEAMMATE_TOOL_NAME;
  }
}

/**
 * The tool a coding harness replies with: `teammate_send` whenever its agent's policy permits it (matching
 * `HARNESS_TOOL_KERNEL`, which lists `teammate_send` up front and loads full `teammate` on demand when starting a
 * chat), falling back to `teammate` only for a policy that lacks `teammate_send`.
 */
export function harnessTeammateTool(agentId: string): TeamChatReplyTool {
  try {
    if (holdsTeammateSendInstead(readAgentToolPolicySync(agentId))) {
      return TEAMMATE_SEND_TOOL_NAME;
    }
    return agentHoldsTeammateTool(agentId, TEAMMATE_SEND_TOOL_NAME) ? TEAMMATE_SEND_TOOL_NAME : TEAMMATE_TOOL_NAME;
  } catch {
    return TEAMMATE_TOOL_NAME;
  }
}

/** The tool the receiver of a team message replies with. */
export function teamChatReplyTool(
  teamChat: Pick<TeamChatRecord, "toAgentId" | "toSessionKey"> | undefined,
): TeamChatReplyTool {
  const agentId = teamChat?.toAgentId;
  return agentId ? teammateToolOfSession({ agentId, sessionKey: teamChat.toSessionKey }) : TEAMMATE_TOOL_NAME;
}

/**
 * Give the receiver of an incoming team message the tool its reply route names,
 * when it holds neither: the one `teammateToolOfSession` returns, written to
 * the session's row with `loadTools`, the store write `tools_load` makes. A
 * session that holds one is already given it (the pick keeps what it loaded),
 * so nothing is added beside it; an agent whose policy holds neither of the
 * pair, or cannot be read, gets nothing, and the route keeps the wording every
 * agent had before. Answers the tool the session holds afterwards, or nothing
 * when it was not given one (no row to write to included).
 *
 * Called before the run starts: a tool written to the row of a session that is
 * mid-run would not reach that run, and the route would name a tool its turn
 * cannot call. Best effort and safe to repeat. Not for a job task: its route
 * names `task_complete`.
 */
export async function giveTeamChatReplyTool(
  teamChat: TeamChatRecord | undefined,
): Promise<TeamChatReplyTool | undefined> {
  const agentId = teamChat?.toAgentId;
  const sessionKey = teamChat?.toSessionKey;
  if (!teamChat || teamChat.direction !== "incoming" || isTeamChatJobTask(teamChat) || !agentId || !sessionKey) {
    return undefined;
  }
  const tool = teammateToolOfSession({ agentId, sessionKey });
  if (!agentHoldsTeammateTool(agentId, tool)) {
    return undefined;
  }
  try {
    const { added, alreadyPresent } = await loadTools(agentId, sessionKey, [tool]);
    return added.length + alreadyPresent.length > 0 ? tool : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether this agent's policy holds the named one of the pair: an agent with
 * no policy holds both, and a policy that cannot be read holds neither.
 */
export function agentHoldsTeammateTool(agentId: string, name: TeamChatReplyTool): boolean {
  try {
    const allowlist = readAgentToolAllowlistSync(agentId);
    return !allowlist || allowlist.has(name);
  } catch {
    return false;
  }
}

/**
 * The tool an agent's every chat sends with when the line must be the same for
 * all of them (a shared chat's reminder): the send-only form when the agent
 * holds it, else `teammate`.
 */
export function teammateSendToolOfAgent(agentId: string): TeamChatReplyTool {
  return agentId && agentHoldsTeammateTool(agentId, TEAMMATE_SEND_TOOL_NAME)
    ? TEAMMATE_SEND_TOOL_NAME
    : TEAMMATE_TOOL_NAME;
}

/** Whether this agent's policy holds `teammate_send` in `teammate`'s place, so that it can start no chat. */
export function agentHoldsTeammateSendInstead(agentId: string): boolean {
  try {
    return holdsTeammateSendInstead(readAgentToolPolicySync(agentId));
  } catch {
    return false;
  }
}
