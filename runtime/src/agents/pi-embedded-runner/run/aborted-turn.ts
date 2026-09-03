/**
 * A run aborted before it said anything leaves no trace, when the caller
 * asked for that (AgentCommandOpts.discardAbortedTurnWithoutReply).
 *
 * A telephony provider cancels its request at every pause while the caller
 * is still speaking, so one sentence can arrive as six aborted turns whose
 * only artefacts are an abandoned partial utterance (the typed input entry)
 * and an empty aborted assistant message. Same mechanics as
 * stripSessionsYieldArtifacts (attempt.ts): pop the trailing entries from the
 * live state and the session file, then rewrite the file. A turn that had
 * already produced reply text is left exactly as it is.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";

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
  inputIdempotencyKey: string | undefined,
): boolean {
  return Boolean(inputIdempotencyKey) && message?.role === "user" && message.idempotencyKey === inputIdempotencyKey;
}

/**
 * Remove the turn's own artefacts when nothing was said. Returns what was
 * removed so the caller can log it; `{ assistant: false, input: false }` means
 * the transcript was left alone (a reply exists, or the shape did not match).
 */
export function stripSilentAbortedTurn(params: {
  session: StrippableSession;
  inputIdempotencyKey: string | undefined;
}): { assistant: boolean; input: boolean } {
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
    if (!removed.input && isTurnInput(last, params.inputIdempotencyKey)) {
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
  let changed = false;
  let fileAssistant = false;
  let fileInput = false;
  while (fileEntries.length > 1) {
    const last = fileEntries.at(-1);
    if (!last || last.type !== "message") {
      break;
    }
    if (!fileAssistant && isSilentAbortedAssistant(last.message)) {
      fileAssistant = true;
    } else if (!fileInput && isTurnInput(last.message, params.inputIdempotencyKey)) {
      fileInput = true;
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
    manager._rewriteFile?.();
  }
  return { assistant: removed.assistant || fileAssistant, input: removed.input || fileInput };
}
