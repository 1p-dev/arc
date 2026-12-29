import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../player-one-db/database.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import type { VisibleIndexMessageDecision } from "../sessions/unread-visible-text.js";
import { readLastReplyFromTranscript, type TranscriptLastReply } from "./last-reply-transcript.js";
import { lastReplyLineOf } from "./last-reply.js";

const log = createSubsystemLogger("sidebar/last-reply");

const SET_LAST_REPLY = "UPDATE session_index SET lastReply = ?, lastReplyAt = ? WHERE sessionKey = ?";

/** The failure's kind only: an error's own text could quote the reply. */
function errorKind(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * Record one message as it is written, when it is a readable reply of the
 * chat's own agent. Called beside the write of `lastText`, before the change is
 * announced, so whoever reads the row again on that event finds the new line.
 * Best effort: a failure never costs the chat its event or its title.
 */
export function recordLastReply(params: {
  sessionKey: string;
  agentId?: string;
  message: unknown;
  visibility: VisibleIndexMessageDecision;
}): void {
  try {
    const agentId = params.agentId || resolveAgentIdFromSessionKey(params.sessionKey);
    const line = lastReplyLineOf({ message: params.message, agentId, visibility: params.visibility });
    if (line) {
      getPlayerOneDb().prepare(SET_LAST_REPLY).run(line, new Date().toISOString(), params.sessionKey);
    }
  } catch (error) {
    log.warn("last reply not recorded", { sessionKey: params.sessionKey, errorKind: errorKind(error) });
  }
}

/**
 * Read a chat's last reply from its transcript again, after messages in it were
 * deleted, redacted, rewound or copied to a new chat. The line is cleared when
 * no reply is found or the transcript cannot be read: words taken out of a chat
 * must not stay in the list. Call it in the chat's lane, before the change is
 * announced.
 */
export async function refreshLastReply(params: {
  sessionKey: string;
  agentId: string;
  transcriptPath: string;
}): Promise<void> {
  const { sessionKey, agentId } = params;
  let reply: TranscriptLastReply | null = null;
  try {
    reply = await readLastReplyFromTranscript({ sessionKey, agentId }, params.transcriptPath);
  } catch (error) {
    log.warn("last reply cleared: transcript not readable", { sessionKey, errorKind: errorKind(error) });
  }
  const at = reply ? (reply.at ?? new Date().toISOString()) : null;
  try {
    await runPlayerOneDbWrite(() =>
      getPlayerOneDb()
        .prepare(SET_LAST_REPLY)
        .run(reply?.line ?? null, at, sessionKey),
    );
  } catch (error) {
    log.warn("last reply not refreshed", { sessionKey, errorKind: errorKind(error) });
  }
}
