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
 * `teammate`'s place, an agent of the worker group holds both, main and the
 * coordinator group hold `teammate`.
 *
 * A session that has already loaded one of the two keeps that one, so nothing
 * here makes it load the other beside it.
 *
 * The policy is read the way the not-found classifier and the turn visibility
 * read it: synchronously, from the config cached on its sources
 * (tools/policy/allowlist.ts). Any failure to read keeps `teammate`, the
 * wording every agent had before.
 */

import { SessionStore } from "../../config/sessions.js";
import { resolveDefaultSessionStorePath } from "../../config/sessions/paths.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { isManagerRole } from "../../sessions/session-role.js";
import type { TeamChatRecord, TeamChatReplyTool } from "../../sessions/team-chat.js";
import { readAgentToolAllowlistSync, readAgentToolPolicySync } from "../tools/policy/allowlist.js";
import {
  holdsTeammateSendInstead,
  TEAMMATE_SEND_TOOL_NAME,
  TEAMMATE_TOOL_NAME,
} from "../tools/policy/teammate-tools.js";

type SessionPlace = Pick<SessionEntry, "role" | "spawnedBy" | "parentSessionKey" | "loadedTools">;

/** Whether a session starts others by default: a manager, or a chat no other session started. */
export function sessionStartsTeammates(entry: SessionPlace | null | undefined): boolean {
  if (!entry) {
    return true;
  }
  return isManagerRole(entry.role) || (!entry.spawnedBy?.trim() && !entry.parentSessionKey?.trim());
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

/** The tool the receiver of a team message replies with. */
export function teamChatReplyTool(
  teamChat: Pick<TeamChatRecord, "toAgentId" | "toSessionKey"> | undefined,
): TeamChatReplyTool {
  const agentId = teamChat?.toAgentId;
  return agentId ? teammateToolOfSession({ agentId, sessionKey: teamChat.toSessionKey }) : TEAMMATE_TOOL_NAME;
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
