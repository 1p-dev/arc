/**
 * A turn a coding harness started on its own, written into its chat as a prompted turn is (Frank, 21 Nov: Arc must
 * never have a turn it does not show). The ACP client hands over what the session said between Arc's prompts
 * (`acp/harness-client/own-turn.ts`); this streams it live under a run of its own and, when it ends, writes it:
 *
 * - what started it first, when the harness said: a message from another of its sessions (Claude Code's own
 *   messaging) as a message from that session, the line Arc's chats show for an incoming agent message, under the
 *   Arc chat whose process sent it when that is one of this gateway's; anything else (a background task of its own
 *   ending, a timer of its own) as a runtime line saying the harness started the turn itself;
 * - then its thinking, text and steps, as `acp-turn-transcript.ts` makes them.
 *
 * Nothing is sent anywhere: the turn's text stays in its chat, as every harness turn's does. A chat in the Trash, or
 * one with no row, records nothing.
 */

import crypto from "node:crypto";
import type { HarnessOwnTurnCause, HarnessOwnTurnSink } from "../acp/harness-client/own-turn.js";
import { resolveAcpSessionCwd } from "../acp/runtime/session-identifiers.js";
import { readAcpSessionEntry } from "../acp/runtime/session-meta.js";
import type { AcpRuntimeEvent } from "../acp/runtime/types.js";
import { harnessDefinitionOf } from "../canon/harnesses/index.js";
import { createAcpTurnTranscript } from "../commands/acp-turn-transcript.js";
import { createAcpTurnTranscriptWriter } from "../commands/acp-turn-writer.js";
import { clearAgentRunContext, emitAgentEvent, registerAgentRunContext } from "../infra/agent-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import { isChatGenerationTrashed } from "../trash/store.js";

const log = createSubsystemLogger("harness-own-turn");

/** The source a peer's message is written with, beside `teammate`'s. */
export const HARNESS_PEER_SOURCE_TOOL = "harness-peer";

/** What started the turn, as its chat reads it first: a peer's message, or a runtime line. */
export function harnessOwnTurnLead(params: {
  harnessName: string;
  cause: HarnessOwnTurnCause | undefined;
  runId: string;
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

export type HarnessOwnTurnDeps = {
  readEntry: typeof readAcpSessionEntry;
  trashed: (sessionKey: string, sessionId: string) => boolean;
  newRunId: () => string;
};

const DEFAULT_DEPS: HarnessOwnTurnDeps = {
  readEntry: readAcpSessionEntry,
  trashed: isChatGenerationTrashed,
  newRunId: () => `harness-own-turn:${crypto.randomUUID()}`,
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
  const startedAt = Date.now();
  registerAgentRunContext(runId, { sessionKey });
  emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", startedAt } });
  // Streamed live now; written whole at the end, behind what started it, which only the end names.
  const live = createAcpTurnTranscript({
    append: () => {},
    emit: (event) => emitAgentEvent({ runId, stream: event.stream, data: event.data }),
    now: () => Date.now(),
  });
  const events: AcpRuntimeEvent[] = [];
  let ended = false;

  const write = async (cause: HarnessOwnTurnCause | undefined, interrupted: boolean) => {
    const lead = harnessOwnTurnLead({ harnessName, cause, runId });
    const writer = createAcpTurnTranscriptWriter({
      runId,
      live: false,
      sessionId,
      sessionKey,
      sessionEntry: entry,
      storePath: read.storePath,
      sessionAgentId: agentId,
      sessionCwd: resolveAcpSessionCwd(entry.acp) ?? "",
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
      live.onEvent(event);
    },
    end(end) {
      if (ended) {
        return;
      }
      ended = true;
      const interrupted = end.reason === "prompt" || end.reason === "closed";
      void write(end.cause, interrupted)
        .catch((error: unknown) => {
          log.warn(
            `evt=harness-own-turn-write-failed session=${sessionKey} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
          );
        })
        .finally(() => {
          emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end", startedAt, endedAt: Date.now() } });
          clearAgentRunContext(runId);
        });
    },
  };
}
