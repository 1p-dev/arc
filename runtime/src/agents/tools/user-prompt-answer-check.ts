import fs from "node:fs";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { InboundSystemEntry } from "../../sessions/system-entry.js";
import { openTranscriptSync } from "../../sessions/transcript-file.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import {
  buildUserPromptUnverifiedNoteText,
  classifyUserPromptAnswerDoor,
  createUserPromptStateScan,
  hasUserPromptResponseMarker,
  isOperatorOwnerAuthoritySource,
  USER_PROMPT_ANSWER_UNVERIFIED_ENTRY_TYPE,
  type UserPromptAnswerSource,
  type UserPromptLedger,
  type UserPromptState,
  verifyUserPromptResponse,
} from "./user-prompt-verify.js";

/**
 * The wiring half of the `user_prompt` answer check (private-repo/1p/plans/ui-cards/,
 * DECISIONS 37), called where an entry joins a turn: the `agent` command, the
 * reply pipeline (`chat.send` and every channel, idle or steering), and a
 * queued input steering a running turn. Warn-only.
 *
 * Text with no marker returns at once: no file is read, nothing is logged and
 * the turn is byte for byte what it was. Text with a marker is verified; a
 * mismatch is logged and comes back as one typed `user-prompt-answer-unverified`
 * entry, which the caller writes beside the message the way it writes the
 * inbound media note, so the agent reads why in the same turn. The message
 * itself is delivered unchanged.
 *
 * The log line is the counter a later blocking change reads:
 * `evt=user_prompt_answer_unverified reason=<reason> door=<door> path=<path>`,
 * against `evt=user_prompt_answer_verified` for the answers that passed.
 */

const defaultLog = createSubsystemLogger("user-prompt");

type CheckLogger = Pick<typeof defaultLog, "info" | "warn">;

export type UserPromptAnswerCheck = {
  /** The message as its sender wrote it. */
  text: string;
  source: UserPromptAnswerSource;
  /** The connection that carried it holds the operator's own authority. */
  senderIsOperator: boolean;
  /** The chat's transcript, resolved only when every other check passed. */
  transcriptPath: () => string | undefined;
  sessionKey?: string;
};

/** The idempotency key of the note; the runner scopes it to its run. */
export const USER_PROMPT_ANSWER_UNVERIFIED_KEY = USER_PROMPT_ANSWER_UNVERIFIED_ENTRY_TYPE;

/** How far back from the end of a transcript the scan reads looking for a prompt's own result. */
export const USER_PROMPT_SCAN_MAX_BYTES = 8 * 1024 * 1024;
const USER_PROMPT_SCAN_CHUNK_BYTES = 256 * 1024;

/**
 * One prompt's state, read BACKWARDS from the end of the transcript and stopped
 * at the `user_prompt` result that issued it. Not a whole-transcript read
 * (`scripts/check-turn-path-whole-reads.mjs`): it runs only for a message that
 * carries a marker and passed the door and sender checks, and reads only as far
 * back as the prompt, which is normally the last few entries. A prompt further
 * back than the ceiling is not found, and the caller says so in the log.
 */
export function readUserPromptStateFromTranscriptFile(
  transcriptPath: string,
  promptId: string,
  limits: { maxBytes?: number; chunkBytes?: number } = {},
): UserPromptState & { exhausted: boolean } {
  const maxBytes = limits.maxBytes ?? USER_PROMPT_SCAN_MAX_BYTES;
  const chunkBytes = limits.chunkBytes ?? USER_PROMPT_SCAN_CHUNK_BYTES;
  const scan = createUserPromptStateScan(promptId);
  const fd = openTranscriptSync(transcriptPath);
  try {
    let position = fs.fstatSync(fd).size;
    let consumed = 0;
    // The start of the oldest line read so far, whose beginning lies further back.
    let carry: Buffer = Buffer.alloc(0);
    while (position > 0 && consumed < maxBytes) {
      const length = Math.min(chunkBytes, position, maxBytes - consumed);
      position -= length;
      consumed += length;
      const chunk = Buffer.alloc(length);
      fs.readSync(fd, chunk, 0, length, position);
      const region = Buffer.concat([chunk, carry]);
      const firstNewline = position === 0 ? -1 : region.indexOf(0x0a);
      if (position > 0 && firstNewline === -1) {
        carry = region;
        continue;
      }
      carry = position === 0 ? Buffer.alloc(0) : region.subarray(0, firstNewline);
      const lines = (position === 0 ? region : region.subarray(firstNewline + 1)).toString("utf8").split("\n");
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        if (scan.push(lines[index] ?? "")) {
          return { ...scan.state(), exhausted: false };
        }
      }
    }
    return { ...scan.state(), exhausted: position > 0 };
  } finally {
    fs.closeSync(fd);
  }
}

function readPromptState(check: UserPromptAnswerCheck, promptId: string, log: CheckLogger): UserPromptState {
  const session = check.sessionKey ?? "unknown";
  try {
    const transcriptPath = check.transcriptPath();
    if (!transcriptPath) {
      return { issued: false, answered: false };
    }
    const { exhausted, ...state } = readUserPromptStateFromTranscriptFile(transcriptPath, promptId);
    if (exhausted) {
      log.warn(
        `evt=user_prompt_scan_ceiling session=${session} prompt=${promptId} maxBytes=${USER_PROMPT_SCAN_MAX_BYTES}`,
      );
    }
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      log.warn(`evt=user_prompt_ledger_unreadable session=${session} error=${JSON.stringify(String(error))}`);
    }
    return { issued: false, answered: false };
  }
}

/** A ledger that reads the transcript on first use, and at most once per prompt. */
function lazyLedger(check: UserPromptAnswerCheck, log: CheckLogger): UserPromptLedger {
  const states = new Map<string, UserPromptState>();
  return {
    stateOf(promptId) {
      let state = states.get(promptId);
      if (!state) {
        state = readPromptState(check, promptId, log);
        states.set(promptId, state);
      }
      return state;
    },
  };
}

/**
 * Check one entry. Returns the note to write beside it when its answer could
 * not be verified, and nothing otherwise. Never throws for a bad transcript and
 * never changes the message.
 */
export function checkUserPromptAnswer(
  check: UserPromptAnswerCheck,
  deps: { log?: CheckLogger } = {},
): InboundSystemEntry | undefined {
  if (!hasUserPromptResponseMarker(check.text)) {
    return undefined;
  }
  const log = deps.log ?? defaultLog;
  const door = classifyUserPromptAnswerDoor(check.source);
  const verdict = verifyUserPromptResponse(
    { text: check.text },
    { door, senderIsOperator: check.senderIsOperator, prompts: lazyLedger(check, log) },
  );
  const fields =
    `door=${door} path=${check.source.path} session=${check.sessionKey ?? "unknown"}` +
    (verdict.promptId ? ` prompt=${verdict.promptId}` : "");
  if (verdict.ok) {
    log.info(`evt=user_prompt_answer_verified ${fields}`);
    return undefined;
  }
  log.warn(`evt=user_prompt_answer_unverified reason=${verdict.reason} ${fields}`);
  return {
    type: USER_PROMPT_ANSWER_UNVERIFIED_ENTRY_TYPE,
    text: buildUserPromptUnverifiedNoteText(verdict, door),
    data: {
      reason: verdict.reason,
      door,
      path: check.source.path,
      ...(verdict.promptId ? { promptId: verdict.promptId } : {}),
    },
    idempotencyKey: USER_PROMPT_ANSWER_UNVERIFIED_KEY,
  };
}

// ---------------------------------------------------------------------------
// The three places an entry joins a turn. Each takes the facts its caller
// already holds, so the caller's own edit stays one call.
// ---------------------------------------------------------------------------

/**
 * The `agent` command's turn (`commands/agent.ts`): the web chat's idle send,
 * and every queued input (a teammate, a connected instance, a harness, the
 * hosted owner) that wakes an idle chat. A system-entry turn carries no
 * person's words and is not checked.
 */
export function checkAgentCommandUserPromptAnswer(params: {
  body: string;
  opts: {
    inputSystemEntry?: unknown;
    inputProvenance?: unknown;
    teamChat?: { record?: { direction?: string } };
    messageChannel?: string;
    ownerAuthoritySource?: SessionOwnerAuthoritySource;
  };
  sessionFile: string | undefined;
  sessionKey?: string;
}): InboundSystemEntry | undefined {
  if (params.opts.inputSystemEntry !== undefined) {
    return undefined;
  }
  return checkUserPromptAnswer({
    text: params.body,
    source: {
      path: "agent-command",
      provenance: params.opts.inputProvenance,
      teamChat: params.opts.teamChat?.record?.direction === "incoming",
      channel: params.opts.messageChannel,
    },
    senderIsOperator: isOperatorOwnerAuthoritySource(params.opts.ownerAuthoritySource),
    transcriptPath: () => params.sessionFile || undefined,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
  });
}

/**
 * The reply pipeline's turn (`auto-reply/reply/get-reply-run.ts`): `chat.send`
 * and every channel, whether the message starts a turn, waits as a follow-up or
 * steers a running one (the steer folds the note into its hidden text).
 */
export function checkReplyPipelineUserPromptAnswer(params: {
  text: string;
  ctx: { InputProvenance?: unknown; Provider?: string };
  sessionCtx: { InputProvenance?: unknown; Provider?: string };
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  transcriptPath: () => string | undefined;
  sessionKey?: string;
}): InboundSystemEntry | undefined {
  return checkUserPromptAnswer({
    text: params.text,
    source: {
      path: "reply-pipeline",
      provenance: params.ctx.InputProvenance ?? params.sessionCtx.InputProvenance,
      channel: params.sessionCtx.Provider ?? params.ctx.Provider,
    },
    senderIsOperator: isOperatorOwnerAuthoritySource(params.ownerAuthoritySource),
    transcriptPath: params.transcriptPath,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
  });
}

/**
 * A queued person's input joining a running turn (`agents/session-input/gateway.ts`):
 * a teammate, a connected instance, a harness, or the hosted owner, whose
 * own-connection proof is the queue row's (`hasTrustedOwnerTurnAuthorization`).
 */
export function checkQueuedSteerUserPromptAnswer(params: {
  input: { text: string; inputProvenance?: unknown; teamChat?: unknown };
  senderIsOperator: boolean;
  transcriptPath: () => string | undefined;
  sessionKey?: string;
}): InboundSystemEntry | undefined {
  return checkUserPromptAnswer({
    text: params.input.text,
    source: {
      path: "queue-steer",
      provenance: params.input.inputProvenance,
      teamChat: params.input.teamChat !== undefined && params.input.teamChat !== null,
    },
    senderIsOperator: params.senderIsOperator,
    transcriptPath: params.transcriptPath,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
  });
}

/**
 * A direct non-turn user append (`gateway/server-methods/chat-append.ts`,
 * `startTurn: false`): runs the same prompt-answer check as a normal turn so a
 * spoofed marker appended without starting a turn is logged and paired with its
 * `user-prompt-answer-unverified` system entry.
 */
export function checkChatAppendUserPromptAnswer(params: {
  text: string;
  provenance?: unknown;
  senderIsOperator: boolean;
  transcriptPath: () => string | undefined;
  sessionKey?: string;
}): InboundSystemEntry | undefined {
  return checkUserPromptAnswer({
    text: params.text,
    source: {
      path: "chat-append",
      provenance: params.provenance,
    },
    senderIsOperator: params.senderIsOperator,
    transcriptPath: params.transcriptPath,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
  });
}
