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
 *
 * A brief from the harness's lead that starts a turn (`startsTurn`, given only by `commands/agent.ts`) on a session
 * with history ends with Arc's new-brief line (`harness-nudges.ts`, R0); a steered message never sets it.
 */

import { harnessTeammateTool } from "../agents/team-chat/reply-tool.js";
import type { SessionEntry } from "../config/sessions.js";
import { type InputProvenance, isToolsLoadContinuationInputProvenance } from "../sessions/input-provenance.js";
import {
  buildTeamChatInboundSystemContext,
  buildTeamChatModelText,
  type TeamChatRunContext,
} from "../sessions/team-chat.js";
import { readHarnessContextFill } from "./harness-client/context-fill.js";
import {
  buildHarnessManagerInputText,
  inputFromHarnessManager,
  teamChatFromHarnessManager,
  teamChatFromPairedPeer,
} from "./harness-manager.js";
import { withHarnessNewBriefLine } from "./harness-nudges.js";

export function buildHarnessInputText(params: {
  body: string;
  sessionEntry: SessionEntry | undefined;
  sessionAgentId: string;
  /** The harness session's own key, for paired-peer lookup when `startsTurn` is absent (e.g. a steer). */
  sessionKey?: string;
  teamChat?: TeamChatRunContext;
  inputProvenance?: InputProvenance;
  /** The message starts a turn of its own on the session (never a steer): the session's key, for R0. */
  startsTurn?: { sessionKey: string };
}): string {
  const { body, sessionEntry, teamChat } = params;
  const newBrief = (text: string, fromLead: boolean) =>
    params.startsTurn
      ? withHarnessNewBriefLine(text, {
          fromLead,
          startsTurn: true,
          fill: readHarnessContextFill(sessionEntry),
          sessionKey: params.startsTurn.sessionKey,
        })
      : text;
  if (teamChat && !isToolsLoadContinuationInputProvenance(params.inputProvenance)) {
    const fromManager = teamChatFromHarnessManager({ entry: sessionEntry, record: teamChat.record });
    const fromPairedPeer = fromManager
      ? undefined
      : teamChatFromPairedPeer({
          recipientKey: params.sessionKey ?? params.startsTurn?.sessionKey ?? teamChat.record.toSessionKey,
          entry: sessionEntry,
          record: teamChat.record,
        });
    const text = buildTeamChatModelText(body, teamChat.record, { fromManager, fromPairedPeer });
    const guidance = buildTeamChatInboundSystemContext(teamChat.record, harnessTeammateTool(params.sessionAgentId));
    return newBrief(guidance ? `${text}\n\n[How to answer this message] ${guidance}` : text, fromManager !== undefined);
  }
  const manager = teamChat
    ? undefined
    : inputFromHarnessManager({ entry: sessionEntry, provenance: params.inputProvenance });
  return manager ? newBrief(buildHarnessManagerInputText(body, manager), true) : body;
}
