/**
 * The running turns a share member's words have joined: their message, or a note about a file they sent, which can
 * quote them. It is noted when the turn reads the words, not when they are queued for it, so a turn that ends first is
 * never noted, and neither is one of a chat that is merely shared. Kept by the turn's own start id
 * (`getActiveEmbeddedTurnId`), the same on every attempt of a turn and never another turn's, so it ends with the turn.
 *
 * What answers in the operator's name reads it (`operator_answer`, `questions` answered_here, `job_provide_input`), and
 * so does the Vault's delete (`tools/oc-vault-tool.delete.ts`): for the rest of such a turn none of them goes through,
 * whatever the operator adds to the turn meanwhile. A turn a restart cut off, or one that goes on with another model,
 * can go on under a new start id, so the words are looked for once more in what it stored
 * (`carryShareMemberWordsOver`).
 *
 * A turn a share's wake starts (Wake now, or the turn after the operator joins a share) is the operator's, and is noted
 * beside them: `questions` answered_here and `job_provide_input` wait there until the turn has read a message the
 * operator typed. The Vault's delete does not read this note.
 */

import type { InputProvenance } from "../sessions/input-provenance.js";
import { readSystemEntryType } from "../sessions/system-entry-reader.js";
import {
  isMidTurnMessageCustomType,
  readMidTurnInputProvenance,
  readMidTurnUiResponse,
} from "../sessions/transcript-records.js";
import { scanTranscriptTailChunks } from "../sessions/transcript-tail-text.js";
import { TURN_START_MESSAGE_FIELD } from "../sessions/turn-start-stamp.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { listSharesForSession } from "../sharing/store.js";
import { SHARE_INPUT_CHANNEL } from "../sharing/types.js";
import { getActiveEmbeddedTurnId } from "./pi-embedded-runner/runs.js";

/** Far more turns than run at once; the oldest go first. */
const REMEMBERED_TURNS = 512;

const { ids: turns, wakes } = resolveGlobalSingleton(Symbol.for("player-one.shareMemberTurns"), () => ({
  ids: new Set<string>(),
  /** The turns a share's wake started that have read nothing the operator typed. */
  wakes: new Set<string>(),
}));

/**
 * A share member's words on their way into the session's running turn. The turn is the one they were queued for: one
 * read just before an attempt ends is reported once that attempt is gone, and still counts for the turn's next one.
 */
export function followShareMemberWords(sessionId: string): { queued: () => void; read: () => void } {
  return followIntoTurn(sessionId, (turnId) => noteTurn(turns, turnId));
}

/** The same for a message the operator typed (`operatorTyped`): once it is read, a share's wake turn takes answers. */
export function followOperatorWords(sessionId: string): { queued: () => void; read: () => void } {
  return followIntoTurn(sessionId, (turnId) => void wakes.delete(turnId ?? ""));
}

function followIntoTurn(sessionId: string, onRead: (turnId: string | undefined) => void) {
  let turnId: string | undefined;
  return {
    queued: () => {
      turnId = getActiveEmbeddedTurnId(sessionId);
    },
    read: () => onRead(turnId),
  };
}

/** Pure. Whether a message that joins a turn is one the operator typed: theirs by its stamp, and not a card's press. */
export function operatorTyped(message: { inputProvenance?: InputProvenance; uiResponse?: unknown }): boolean {
  const { inputProvenance: from, uiResponse } = message;
  return from?.kind === "external_user" && from.origin === "operator" && uiResponse === undefined;
}

function noteTurn(noted: Set<string>, turnId: string | undefined): void {
  if (!turnId) {
    return;
  }
  noted.add(turnId);
  if (noted.size > REMEMBERED_TURNS) {
    for (const oldest of noted) {
      noted.delete(oldest);
      break;
    }
  }
}

export function resetShareMemberTurnsForTest(): void {
  turns.clear();
  wakes.clear();
}

/** Whether a share member's words have joined the turn this session runs now. */
export function shareMemberWordsInTurn(sessionId: string | undefined): boolean {
  const turnId = sessionId ? getActiveEmbeddedTurnId(sessionId) : undefined;
  return turnId !== undefined && turns.has(turnId);
}

/** Whether a share's wake started the turn this session runs now, and it has read nothing the operator typed. */
export function shareWakeWithoutOperatorWords(sessionId: string | undefined): boolean {
  const turnId = sessionId ? getActiveEmbeddedTurnId(sessionId) : undefined;
  return turnId !== undefined && wakes.has(turnId);
}

/** Why a tool that would answer in the operator's name does not, and what the agent says to them instead. */
export const SHARE_MEMBER_IN_TURN = {
  code: "share_member_in_turn",
  message:
    "Not passed on, and the question is still open. What a member of a share sent has joined this turn, so nothing " +
    "can be answered in the operator's name for the rest of this turn. Tell the operator now that the " +
    "question is still open: they can press its button, answer it in the Inbox, or type their answer again in their " +
    "next message.",
} as const;

/** The same in a turn a share's wake started, until the operator types in it. */
export const SHARE_WAKE_TURN = {
  code: "share_wake_turn",
  message:
    "Not passed on, and the question is still open. A share started this turn, and the operator has typed nothing in " +
    "it yet. Tell the operator now that the question is still open: they can press its button, answer it in the " +
    "Inbox, or type their answer here.",
} as const;

const RESTART = "gateway-restart";
const SHARE_WAKE = "share-wake";

/**
 * Note a run a share's wake starts, and one that goes on with a turn a restart cut off or a model failed, when a
 * member's words had joined that turn or a share's wake had started it.
 */
export function carryShareMemberWordsOver(run: {
  turnStartId?: string;
  sessionKey?: string;
  sessionFile?: string;
  resumeFailedTurn?: boolean;
  inputSystemEntry?: { type: string };
  inputSystemEntries?: ReadonlyArray<{ type: string }>;
}): void {
  const entries = run.inputSystemEntries ?? (run.inputSystemEntry ? [run.inputSystemEntry] : []);
  const restarted = entries.some(({ type }) => type === RESTART);
  // The next model's run is given the same entry again; what the turn has read since is in what it stored.
  if (run.resumeFailedTurn !== true && entries.some(({ type }) => type === SHARE_WAKE)) {
    noteTurn(wakes, run.turnStartId);
  }
  if (!run.sessionFile || (!restarted && run.resumeFailedTurn !== true)) {
    return;
  }
  // Newest first: the entries of the cut-off turn, and of the one it took up itself after an earlier restart.
  const read: { turnId?: string; typed?: boolean; wake?: boolean } = {};
  let tookUp = false;
  const found = scanTranscriptTailChunks(run.sessionFile, (text) => {
    for (const line of text.split("\n").toReversed()) {
      const entry = readStoredEntry(line);
      if (entry?.turnId && entry.turnId !== read.turnId) {
        if (read.turnId !== undefined && !tookUp) {
          return false;
        }
        read.turnId = entry.turnId;
        tookUp = false;
      }
      tookUp ||= read.turnId !== undefined && entry?.type === RESTART;
      // Or a turn noted here already: the first model's try at this one, which stored little before it failed.
      if (entry?.turnId && (entry.memberWords || turns.has(entry.turnId))) {
        return true;
      }
      if (entry?.turnId) {
        read.typed ||= entry.typed;
        read.wake ||= !read.typed && (entry.type === SHARE_WAKE || wakes.has(entry.turnId));
      }
    }
    return undefined;
  });
  if (read.wake) {
    noteTurn(wakes, run.turnStartId);
  } else if (read.typed) {
    // A check after a compaction goes by an id the first model's check may have had, noted before the operator typed.
    wakes.delete(run.turnStartId ?? "");
  }
  // Whose words a turn too long to read back to its start holds is not known, so it counts where a share could have
  // brought some. The next model's run whose turn was found has kept its id, and is noted already if any joined.
  const unknown = found.status === "cap-exceeded" && (restarted || read.turnId === undefined);
  if ((found.status === "found" && found.value) || (unknown && chatHasShare(run.sessionKey))) {
    noteTurn(turns, run.turnStartId);
  }
}

/** Whether a share is or was bound to the chat; one that has ended may have brought words into the turn before. */
function chatHasShare(sessionKey: string | undefined): boolean {
  if (!sessionKey) {
    return false;
  }
  try {
    return listSharesForSession(sessionKey).some((share) => share.localSessionKey === sessionKey);
  } catch {
    return true;
  }
}

/** A transcript line's turn, its runtime entry type, and whether a share member sent it or the operator typed it. */
function readStoredEntry(
  line: string,
): { turnId?: string; type?: string; memberWords: boolean; typed: boolean } | undefined {
  if (!line.includes(TURN_START_MESSAGE_FIELD) && !line.includes(RESTART)) {
    return undefined;
  }
  try {
    const entry = JSON.parse(line) as { customType?: unknown; message?: object; details?: object };
    const stamped = { ...entry.details, ...entry.message } as Record<string, unknown>;
    const turnId = stamped[TURN_START_MESSAGE_FIELD];
    const type = readSystemEntryType(entry.message);
    const inputProvenance = readMidTurnInputProvenance(entry);
    const joined =
      isMidTurnMessageCustomType(entry.customType) && inputProvenance?.sourceChannel === SHARE_INPUT_CHANNEL;
    return {
      ...(typeof turnId === "string" ? { turnId } : {}),
      ...(type ? { type } : {}),
      memberWords: joined || type === "share-announcement",
      typed: operatorTyped({ inputProvenance, uiResponse: readMidTurnUiResponse(entry) }),
    };
  } catch {
    return undefined;
  }
}
