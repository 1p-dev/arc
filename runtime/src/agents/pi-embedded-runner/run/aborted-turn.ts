/**
 * A run aborted before it said anything leaves no trace, when the caller
 * asked for that (AgentCommandOpts.discardAbortedTurnWithoutReply).
 *
 * A telephony provider cancels its request at every pause while the caller
 * is still speaking, so one sentence can arrive as six aborted turns whose
 * only artifacts are an abandoned partial utterance and an empty aborted
 * assistant message. The provider re-sends the whole utterance on the next
 * request, so the partial is not history, it is noise. Same mechanics as
 * stripSessionsYieldArtifacts (attempt.ts): pop the trailing entries from the
 * live state and the session file, then rewrite the file. A turn that had
 * already produced reply text is left exactly as it is -- partial reply, its
 * aborted stop reason and all -- so what the caller heard stays in the chat,
 * marked interrupted.
 *
 * The turn's own input is identified two ways, because a phone turn stopped
 * being a typed entry (operator ruling, 2026-09-03) and an ordinary user turn
 * carries no idempotency key. `inputIdempotencyKey` names it when the turn had
 * one. Otherwise the run's own identity does: `captureTurnInputBoundary` reads
 * where this run's first row will land, the instant before the turn
 * dispatches, and only the row AT that position is the turn's input. A row
 * further along arrived after it (a steer that joined the turn), a row before
 * it belongs to an earlier turn, and neither is ever removed. Given neither a
 * key nor a boundary, no user row goes at all.
 *
 * Only a telephony turn reaches the keyless rule: the option gating this
 * whole discard is defaulted from the run's telephony routing scope
 * (commands/agent.ts, `isTelephonyRoutingScope`) and nothing else sets it, so
 * an ordinary chat and a browser voice call are untouched.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { rehydrateTailSessionManagerFromDisk } from "../../../sessions/session-manager-tail.js";

type StrippableSession = {
  agent: { state: { messages: AgentMessage[] } };
  sessionManager?: unknown;
};

type FileEntry = {
  type?: string;
  id?: string;
  parentId?: string | null;
  message?: { role?: string; stopReason?: string; content?: unknown; idempotencyKey?: string };
};

type StrippableSessionManager = {
  fileEntries?: FileEntry[];
  byId?: Map<string, { id: string }>;
  leafId?: string | null;
  _rewriteFile?: () => void;
};

/** Where this run's own first row lands, in the live state and in the session file. */
export type TurnInputBoundary = {
  messageIndex: number;
  fileEntryIndex: number;
};

/** How this run's own input is recognized among the trailing rows of one store. */
type TurnInputIdentity = {
  /** The typed input's key, when the turn had one. */
  idempotencyKey?: string | undefined;
  /** Position of the first row this run appended to this store. */
  ownFirstRowIndex?: number | undefined;
};

/**
 * Read the boundary immediately before the turn dispatches: the next row
 * appended to either store is this run's own input. A session with no file
 * gets an index no entry can hold, so nothing is ever removed from one.
 */
export function captureTurnInputBoundary(session: StrippableSession): TurnInputBoundary {
  const manager = session.sessionManager as StrippableSessionManager | undefined;
  return {
    messageIndex: session.agent.state.messages.length,
    fileEntryIndex: manager?.fileEntries?.length ?? -1,
  };
}

function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) =>
      block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "",
    )
    .join("");
}

/** Whether a message carries any non-blank text. */
export function messageHasText(message: { content?: unknown } | undefined): boolean {
  return Boolean(message) && textOf(message?.content).trim() !== "";
}

function isSilentAbortedAssistant(
  message: { role?: string; stopReason?: string; content?: unknown } | undefined,
): boolean {
  return message?.role === "assistant" && message.stopReason === "aborted" && textOf(message.content).trim() === "";
}

function isTurnInput(
  message: { role?: string; idempotencyKey?: string } | undefined,
  index: number,
  input: TurnInputIdentity,
): boolean {
  if (message?.role !== "user") {
    return false;
  }
  if (input.idempotencyKey) {
    return message.idempotencyKey === input.idempotencyKey;
  }
  return input.ownFirstRowIndex !== undefined && index === input.ownFirstRowIndex;
}

/**
 * Remove the turn's own artifacts when nothing was said. Returns what was
 * removed so the caller can log it; `{ assistant: false, input: false }` means
 * the transcript was left alone (a reply exists, or the shape did not match).
 */
export function stripSilentAbortedTurn(params: {
  session: StrippableSession;
  inputIdempotencyKey: string | undefined;
  /** Where this run's own rows begin, for a turn whose input carries no key. */
  turnInputBoundary?: TurnInputBoundary;
}): { assistant: boolean; input: boolean } {
  const stateInput: TurnInputIdentity = {
    idempotencyKey: params.inputIdempotencyKey,
    ownFirstRowIndex: params.turnInputBoundary?.messageIndex,
  };
  const removed = { assistant: false, input: false };
  const state = params.session.agent.state.messages;
  const kept = state.slice();
  while (kept.length > 0) {
    const last = kept.at(-1) as { role?: string; stopReason?: string; content?: unknown; idempotencyKey?: string };
    if (!removed.assistant && isSilentAbortedAssistant(last)) {
      kept.pop();
      removed.assistant = true;
      continue;
    }
    if (!removed.input && isTurnInput(last, kept.length - 1, stateInput)) {
      kept.pop();
      removed.input = true;
      continue;
    }
    break;
  }
  if (kept.length !== state.length) {
    params.session.agent.state.messages = kept;
  }

  const manager = params.session.sessionManager as StrippableSessionManager | undefined;
  const fileEntries = manager?.fileEntries;
  const byId = manager?.byId;
  if (!manager || !fileEntries || !byId) {
    return removed;
  }
  const fileInput: TurnInputIdentity = {
    idempotencyKey: params.inputIdempotencyKey,
    ownFirstRowIndex: params.turnInputBoundary?.fileEntryIndex,
  };
  let changed = false;
  let fileAssistant = false;
  let fileInputRemoved = false;
  while (fileEntries.length > 1) {
    const last = fileEntries.at(-1);
    if (!last || last.type !== "message") {
      break;
    }
    if (!fileAssistant && isSilentAbortedAssistant(last.message)) {
      fileAssistant = true;
    } else if (!fileInputRemoved && isTurnInput(last.message, fileEntries.length - 1, fileInput)) {
      fileInputRemoved = true;
    } else {
      break;
    }
    fileEntries.pop();
    if (last.id) {
      byId.delete(last.id);
    }
    manager.leafId = last.parentId ?? null;
    changed = true;
  }
  if (changed) {
    rehydrateTailSessionManagerFromDisk(manager);
    manager._rewriteFile?.();
  }
  return { assistant: removed.assistant || fileAssistant, input: removed.input || fileInputRemoved };
}
