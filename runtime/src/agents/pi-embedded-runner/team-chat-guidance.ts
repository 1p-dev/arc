import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildTeamChatGuidanceSystemEntry, type TeamChatRecord } from "../../sessions/team-chat.js";
import { teamChatReplyTool } from "../team-chat/reply-tool.js";

/**
 * Queue the typed guidance before AgentSession starts the prompt. Pi emits the
 * prompt first, then drains this queue before its first provider call, giving
 * one ordered turn: visible teammate message, hidden guidance, assistant.
 */
export function queueTrailingTeamChatGuidance(
  steer: (message: AgentMessage) => void,
  params: {
    teamChat?: TeamChatRecord;
    idempotencyKey: string;
    now?: number;
  },
): AgentMessage | undefined {
  const guidance = buildTeamChatGuidanceSystemEntry({ ...params, replyTool: teamChatReplyTool(params.teamChat) });
  if (!guidance) {
    return undefined;
  }
  steer(guidance);
  return guidance;
}
