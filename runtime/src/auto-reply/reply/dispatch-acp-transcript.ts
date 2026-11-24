import { resolveAcpSessionCwd } from "../../acp/runtime/session-identifiers.js";
import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import { createAcpTurnTranscriptWriter } from "../../commands/acp-turn-writer.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";

/**
 * The writer of a harness turn that comes through the reply dispatcher (`chat.send`, a channel's message), the one the
 * `agent` RPC's turn has (`commands/acp-turn-writer.ts`): the turn's message, its steps with what each was called with
 * and reported, and its reply, masked of stored secrets, so no route keeps less of a turn than another (lane M's live
 * check, 22 Nov 2026: a `chat.send` turn kept only its reply's text, and a channel's nothing).
 *
 * Its live events are the projector's to send (`dispatch-acp.ts`), so it writes rows and sends none. A session with no
 * row yet has none: its caller writes what it wrote before.
 */
export function openDispatchTranscript(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  /** Keys the turn's user message; `chat.send` writes the message under the same one, so it is written once. */
  runId: string;
  userText: string;
  /** The page's id for the message (`chat.send`'s idempotency key), stamped on its row: the page's delivery proof. */
  clientMessageId?: string;
  inputProvenance?: InputProvenance;
  turnModel: () => Promise<{ provider: string; model: string } | undefined>;
}) {
  const read = readAcpSessionEntry({ cfg: params.cfg, sessionKey: params.sessionKey });
  const entry = read?.entry;
  if (!read || !entry?.sessionId) {
    return undefined;
  }
  return createAcpTurnTranscriptWriter({
    runId: params.runId,
    live: false,
    sessionId: entry.sessionId,
    sessionKey: params.sessionKey,
    sessionEntry: entry,
    storePath: read.storePath,
    sessionAgentId: resolveAgentIdFromSessionKey(params.sessionKey),
    sessionCwd: resolveAcpSessionCwd(entry.acp) ?? "",
    userText: params.userText,
    ...(params.clientMessageId ? { clientMessageId: params.clientMessageId } : {}),
    ...(params.inputProvenance ? { inputProvenance: params.inputProvenance } : {}),
    turnModel: params.turnModel,
  });
}
