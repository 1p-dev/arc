/**
 * A message as a coding harness reads it, whether it starts a turn (`commands/agent.ts`) or joins a running one
 * (`acp/harness-steer.ts`): one builder, so a steered message reads exactly as a queued one would.
 *
 * - A teammate's message: the message with its sender and metadata, then the reply route and rules an embedded agent
 *   reads in its hidden guidance entry (`buildTeamChatInboundSystemContext`), in the same words. A harness keeps no Arc
 *   entries of its own, so they ride the prompt. Nothing is sent back for it: it answers with the tool named here, or
 *   not at all.
 * - A message from the session that started the harness, outside team chat: tagged as its manager's
 *   (`acp/harness-manager.ts`), so the harness acts on it.
 * - Anything else (the operator's own words): as sent.
 */

import { harnessTeammateTool } from "../agents/team-chat/reply-tool.js";
import type { SessionEntry } from "../config/sessions.js";
import { type InputProvenance, isToolsLoadContinuationInputProvenance } from "../sessions/input-provenance.js";
import {
  buildTeamChatInboundSystemContext,
  buildTeamChatModelText,
  type TeamChatRunContext,
} from "../sessions/team-chat.js";
import {
  buildHarnessManagerInputText,
  inputFromHarnessManager,
  teamChatFromHarnessManager,
} from "./harness-manager.js";

export function buildHarnessInputText(params: {
  body: string;
  sessionEntry: SessionEntry | undefined;
  sessionAgentId: string;
  teamChat?: TeamChatRunContext;
  inputProvenance?: InputProvenance;
}): string {
  const { body, sessionEntry, teamChat } = params;
  if (teamChat && !isToolsLoadContinuationInputProvenance(params.inputProvenance)) {
    const text = buildTeamChatModelText(body, teamChat.record, {
      fromManager: teamChatFromHarnessManager({ entry: sessionEntry, record: teamChat.record }),
    });
    const guidance = buildTeamChatInboundSystemContext(teamChat.record, harnessTeammateTool(params.sessionAgentId));
    return guidance ? `${text}\n\n[How to answer this message] ${guidance}` : text;
  }
  const manager = teamChat
    ? undefined
    : inputFromHarnessManager({ entry: sessionEntry, provenance: params.inputProvenance });
  return manager ? buildHarnessManagerInputText(body, manager) : body;
}
