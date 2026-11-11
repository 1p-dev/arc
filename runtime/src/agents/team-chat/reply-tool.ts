/**
 * Which tool the receiver of a team message replies with.
 *
 * The reply route every incoming team message carries is a line the agent
 * copies into its call (sessions/team-chat.ts,
 * `buildTeamChatInboundSystemContext`). A coding agent holds `teammate_send`
 * in place of `teammate` (tools/policy/teammate-tools.ts), so a route that
 * said `teammate(action="send", ...)` named a tool it can neither call nor
 * load, and a background worker's report never left its session. The route
 * names the tool its receiver holds.
 *
 * The receiver's policy is read the way the not-found classifier and the turn
 * visibility read it: synchronously, from the config cached on its sources
 * (tools/policy/allowlist.ts). Any failure to read keeps `teammate`, the
 * wording every agent had before, and so does a policy that could not be
 * read, which that reader answers as deny-all.
 */

import type { TeamChatRecord, TeamChatReplyTool } from "../../sessions/team-chat.js";
import { readAgentToolPolicySync } from "../tools/policy/allowlist.js";
import {
  holdsTeammateSendInstead,
  TEAMMATE_SEND_TOOL_NAME,
  TEAMMATE_TOOL_NAME,
} from "../tools/policy/teammate-tools.js";

export function teamChatReplyTool(teamChat: Pick<TeamChatRecord, "toAgentId"> | undefined): TeamChatReplyTool {
  const agentId = teamChat?.toAgentId;
  if (!agentId) {
    return TEAMMATE_TOOL_NAME;
  }
  try {
    return holdsTeammateSendInstead(readAgentToolPolicySync(agentId)) ? TEAMMATE_SEND_TOOL_NAME : TEAMMATE_TOOL_NAME;
  } catch {
    return TEAMMATE_TOOL_NAME;
  }
}
