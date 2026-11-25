/**
 * A turn a coding harness started on its own, written into its chat as a prompted turn is (Frank, 21 Nov: Arc must
 * never have a turn it does not show). The ACP client hands over what the session said between Arc's prompts
 * (`acp/harness-client/own-turn.ts`); this keeps it and, when it ends, writes it, and the chat reads it then:
 *
 * - what started it first, when the harness said: a message from another of its sessions (Claude Code's own
 *   messaging) as a message from that session, the line Arc's chats show for an incoming agent message, under the
 *   Arc chat whose process sent it when that is one of this gateway's; anything else (a background task of its own
 *   ending, a timer of its own) as a runtime line saying the harness started the turn itself;
 * - then its thinking, text and steps, as `acp-turn-transcript.ts` makes them.
 *
 * Nothing is sent anywhere: the turn's text stays in its chat, as every harness turn's does. A chat in the Trash, or
 * one with no row, records nothing.
 *
 * It is not streamed live as a run: a run Arc did not start would be counted in flight (`gateway/active-runs.ts`),
 * resumed after a restart as if Arc had started it, and offered a Stop that stops nothing Arc holds.
 */

import crypto from "node:crypto";
import type { HarnessOwnTurnCause, HarnessOwnTurnSink } from "../acp/harness-client/own-turn.js";
import { resolveAcpSessionCwd } from "../acp/runtime/session-identifiers.js";
import { readAcpSessionEntry } from "../acp/runtime/session-meta.js";
import type { AcpRuntimeEvent } from "../acp/runtime/types.js";
import { harnessTurnModel } from "../agents/harness-chat-model/chat-models.js";
import { harnessDefinitionOf } from "../canon/harnesses/index.js";
import { createAcpTurnTranscriptWriter } from "../commands/acp-turn-writer.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { type MessageOrigin, moreOutsideOrigin, turnProvenanceStamp } from "../sessions/message-origin.js";
import { originOfSessionRow, readSessionOrigin } from "../sessions/session-origin.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import { isChatGenerationTrashed } from "../trash/store.js";

const log = createSubsystemLogger("harness-own-turn");

/** The source a peer's message is written with, beside `teammate`'s. */
export const HARNESS_PEER_SOURCE_TOOL = "harness-peer";

/** What started the turn, as its chat reads it first: a peer's message, or a runtime line. */
export function harnessOwnTurnLead(params: {
  harnessName: string;
  cause?: HarnessOwnTurnCause;
  runId: string;
  /** The origin a peer's message carries (`peerMessageOrigin`); none leaves it unstamped, which is outside. */
  origin?: MessageOrigin;
}): { userText: string; inputProvenance: InputProvenance } | { systemEntry: InputSystemEntry } {
  const { cause, harnessName } = params;
  if (cause?.kind === "peer") {
    const sender = cause.name ?? cause.from ?? "another session";
    const body = cause.body ?? `(${sender} sent a message through ${harnessName}'s own messaging.)`;
    return {
      // Under the Arc chat it came from when that is known; otherwise the sender's own name leads the text.
      userText: cause.fromSessionKey ? body : `${sender}: ${body}`,
      inputProvenance: {
        kind: "inter_session",
        ...(cause.fromSessionKey ? { sourceSessionKey: cause.fromSessionKey } : {}),
        sourceTool: HARNESS_PEER_SOURCE_TOOL,
        // The origin travels as a turn stamp does (`turnProvenanceStamp`); a peer message carries no scheduled jobs.
        ...turnProvenanceStamp(params.origin ? { origin: params.origin, passedOn: true } : undefined),
      },
    };
  }
  const why =
    cause?.kind === "task-notification"
      ? cause.subkind === "scheduled-trigger"
        ? ": a timer of its own fired"
        : cause.subkind === "peer-send-message"
          ? ": another of its sessions sent it a message"
          : ": a background task of its own ended"
      : "";
  return {
    systemEntry: {
      type: "acp-progress",
      text: `${harnessName} started this turn on its own${why}.`,
      idempotencyKey: `${params.runId}:lead`,
      data: { source: "acp", event: "own-turn", runId: params.runId, ...(cause ? { cause: cause.kind } : {}) },
    },
  };
}

/**
 * The origin a peer's message to a harness carries: the origin the harness session's row explicitly records, never a
 * default (`originOfSessionRow`), and when the message names the Arc chat that sent it, the more outside of that and
 * the sender's recorded origin. None when either records none or the sender's row will not read: the message is then
 * unstamped, which is outside. A peer is another session of the same harness on the same machine, so its message is
 * as inside as the sessions it passed between, and no wider.
 */
export function peerMessageOrigin(params: {
  harnessOrigin: MessageOrigin | undefined;
  fromSessionKey?: string;
  readOrigin: (sessionKey: string) => MessageOrigin | undefined;
}): MessageOrigin | undefined {
  if (params.harnessOrigin === undefined) {
    return undefined;
  }
  const from = params.fromSessionKey?.trim();
  if (!from) {
    return params.harnessOrigin;
  }
  let senderOrigin: MessageOrigin | undefined;
  try {
    senderOrigin = params.readOrigin(from);
  } catch {
    return undefined;
  }
  return senderOrigin === undefined ? undefined : moreOutsideOrigin(params.harnessOrigin, senderOrigin);
}

export type HarnessOwnTurnDeps = {
  readEntry: typeof readAcpSessionEntry;
  trashed: (sessionKey: string, sessionId: string) => boolean;
  newRunId: () => string;
  /** The model the harness ran the turn on, for its reply rows (`harnessTurnModel`); absent, the rows name none. */
  turnModel?: typeof harnessTurnModel;
  /** A session's explicitly recorded origin (`readSessionOrigin`), for a peer's message; absent, it is that reader. */
  readOrigin?: (sessionKey: string) => MessageOrigin | undefined;
};

const DEFAULT_DEPS: HarnessOwnTurnDeps = {
  readEntry: readAcpSessionEntry,
  trashed: isChatGenerationTrashed,
  newRunId: () => `harness-own-turn:${crypto.randomUUID()}`,
  turnModel: harnessTurnModel,
  readOrigin: readSessionOrigin,
};

/** The record of one own turn of `sessionKey`'s harness, or none for a chat that cannot have one now. */
export function recordHarnessOwnTurn(
  params: { sessionKey: string; harness: string },
  deps: HarnessOwnTurnDeps = DEFAULT_DEPS,
): HarnessOwnTurnSink | undefined {
  const { sessionKey } = params;
  const read = deps.readEntry({ sessionKey });
  const entry = read?.entry;
  const sessionId = entry?.sessionId;
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  if (!read || !entry || !sessionId || !agentId || deps.trashed(sessionKey, sessionId)) {
    return undefined;
  }
  const harnessName = harnessDefinitionOf(params.harness)?.displayName ?? params.harness;
  const runId = deps.newRunId();
  // The turn began with its first update, and the endpoint's calls for it are the ones recorded from now on.
  const startedAt = Date.now();
  // Written whole at the end, behind what started it, which only the end names.
  const events: AcpRuntimeEvent[] = [];
  let ended = false;

  const write = async (cause: HarnessOwnTurnCause | undefined, interrupted: boolean) => {
    const origin =
      cause?.kind === "peer"
        ? peerMessageOrigin({
            harnessOrigin: originOfSessionRow(sessionKey, entry as Parameters<typeof originOfSessionRow>[1]),
            ...(cause.fromSessionKey ? { fromSessionKey: cause.fromSessionKey } : {}),
            readOrigin: deps.readOrigin ?? readSessionOrigin,
          })
        : undefined;
    const lead = harnessOwnTurnLead({ harnessName, runId, ...(cause ? { cause } : {}), ...(origin ? { origin } : {}) });
    const writer = createAcpTurnTranscriptWriter({
      runId,
      live: false,
      startedAt,
      sessionId,
      sessionKey,
      sessionEntry: entry,
      storePath: read.storePath,
      sessionAgentId: agentId,
      sessionCwd: resolveAcpSessionCwd(entry.acp) ?? "",
      // Its reply rows name the model it ran on, as a prompted turn's do: the session's as it stands when written.
      ...(deps.turnModel
        ? {
            turnModel: async () =>
              await deps.turnModel?.({
                cfg: read.cfg,
                sessionKey,
                meta: deps.readEntry({ sessionKey })?.acp ?? entry.acp,
              }),
          }
        : {}),
      ...("userText" in lead
        ? { userText: lead.userText, inputProvenance: lead.inputProvenance }
        : { userText: "", systemEntries: [lead.systemEntry] }),
    });
    await writer.start();
    for (const event of events) {
      writer.onEvent(event);
    }
    await writer.settle({ interrupted });
  };

  return {
    event(event) {
      if (ended) {
        return;
      }
      events.push(event);
    },
    end(end) {
      if (ended) {
        return;
      }
      ended = true;
      const interrupted = end.reason === "prompt" || end.reason === "closed";
      void write(end.cause, interrupted).catch((error: unknown) => {
        log.warn(
          `evt=harness-own-turn-write-failed session=${sessionKey} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
        );
      });
    },
  };
}
