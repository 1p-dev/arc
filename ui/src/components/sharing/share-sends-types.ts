/**
 * What files-and-wake answers (lanes/files-and-wake.md, "Data and wire
 * shapes"): the chat's wake state on `shares.list { sessionKey }`, the sends
 * of a document from `shares.sends.list`, and the answers of `shares.send`
 * and `shares.wake`. One reader per type; a value of the wrong shape reads as
 * its safe default (no word, no count, no button).
 */

import { SHARE_SEND_STATES, SHARE_SYNC_STATES, type ShareSendState, type ShareSyncState } from "@/lib/sharing-vocabulary";
import {
  asRow,
  readArray,
  readBoolean,
  readCount,
  readFinite,
  readId,
  readOneOf,
  readRows,
  readString,
  readStringOrNull,
  type Row,
} from "./wire-read";

export type ShareWakeCard = {
  /** The sender's instance key, what Always keys on (A23). */
  senderKey: string;
  sender: { name: string; installation: string | null; participantIds: string[] };
  sends: Array<{ shareId: string; shareName: string; filename: string; count: number }>;
  messages: number;
  since: number | null;
  always: boolean;
  /** Arrivals past the injection cap, waiting for the next turn (finding 9). */
  heldForBoundary: number;
  held: null | { by: "minute"; dueAt: number | null } | { by: "day"; resetsAt: number | null } | { by: "trashed" };
};

export type ShareChatWakeState = {
  cards: ShareWakeCard[];
  /** Share ids with "anyone in this share wakes this chat" on (finding 11). */
  alwaysAnyone: string[];
  alwaysFor: Array<{ shareId: string; senderKey: string }>;
  budget: { used: number; limit: number | null; resetsAt: number | null };
  /** The chat runs on a coding harness: a share starts no turn in it. */
  harnessChat?: true;
};

export const EMPTY_WAKE_STATE: ShareChatWakeState = {
  cards: [],
  alwaysAnyone: [],
  alwaysFor: [],
  budget: { used: 0, limit: null, resetsAt: null },
};

function readHeld(value: unknown): ShareWakeCard["held"] {
  const row = asRow(value);
  if (!row) return null;
  if (row.by === "minute") return { by: "minute", dueAt: readFinite(row.dueAt) };
  if (row.by === "day") return { by: "day", resetsAt: readFinite(row.resetsAt) };
  if (row.by === "trashed") return { by: "trashed" };
  return null;
}

export function readWakeCard(row: Row): ShareWakeCard | null {
  // files-and-wake's draft names it senderInstanceKey; A23 made senderKey the one name.
  const senderKey = readId(row.senderKey) ?? readId(row.senderInstanceKey);
  if (!senderKey) return null;
  const sender = asRow(row.sender) ?? {};
  return {
    senderKey,
    sender: {
      name: readString(sender.name),
      installation: readStringOrNull(sender.installation),
      participantIds: readArray(sender.participantIds).filter((id): id is string => typeof id === "string"),
    },
    sends: readRows(row.sends, (send) => {
      const shareId = readId(send.shareId);
      const filename = readId(send.filename);
      const count = readCount(send.count);
      return shareId && filename && count > 0
        ? { shareId, shareName: readString(send.shareName), filename, count }
        : null;
    }),
    messages: readCount(row.messages),
    since: readFinite(row.since),
    always: readBoolean(row.always),
    heldForBoundary: readCount(row.heldForBoundary),
    held: readHeld(row.held),
  };
}

export function readWakeState(value: unknown): ShareChatWakeState {
  const row = asRow(value);
  if (!row) return EMPTY_WAKE_STATE;
  const budget = asRow(row.budget) ?? {};
  const limit = readFinite(budget.limit);
  return {
    cards: readRows(row.cards, readWakeCard).filter((card) => card.messages > 0 || card.sends.length > 0),
    alwaysAnyone: readArray(row.alwaysAnyone).filter((id): id is string => typeof id === "string"),
    alwaysFor: readRows(row.alwaysFor, (item) => {
      const shareId = readId(item.shareId);
      const senderKey = readId(item.senderKey);
      return shareId && senderKey ? { shareId, senderKey } : null;
    }),
    budget: {
      used: readCount(budget.used),
      limit: limit !== null && limit > 0 ? Math.floor(limit) : null,
      resetsAt: readFinite(budget.resetsAt),
    },
    ...(readBoolean(row.harnessChat) ? { harnessChat: true as const } : {}),
  };
}

export type ShareHunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] };

export type ShareSendDetails =
  | { kind: "text"; added: number; removed: number; hunkCount: number; patchComplete: boolean }
  | { kind: "binary"; sizeBefore: number | null; sizeAfter: number | null }
  | { kind: "unmeasured" };

export type ShareSendView = {
  sendId: string;
  filename: string;
  direction: "sent" | "received";
  sender: { participantId: string; name: string; installation: string | null; self: boolean };
  recipients: Array<{ participantId: string; name: string; outcome: string }> | null;
  /** Who fetched it, on a sent row in answer to a fetch (finding 7). */
  requester: { name: string } | null;
  note: string;
  details: ShareSendDetails;
  /** Null when the hunks could not be read at all; empty when there are none. */
  hunkList: ShareHunk[] | null;
  sha256: string;
  builtOnSha256: string | null;
  size: number | null;
  state: ShareSendState | null;
  createdAt: number | null;
  /** Received rows: this copy against that send, now (D17). */
  sync: ShareSyncState | null;
};

export type ShareCopyState = { filename: string; copy: { sha256: string; size: number | null } | null };

function readDetails(value: unknown): ShareSendDetails {
  const row = asRow(value);
  if (row?.kind === "text") {
    return {
      kind: "text",
      added: readCount(row.added),
      removed: readCount(row.removed),
      hunkCount: readCount(row.hunkCount),
      patchComplete: row.patchComplete !== false,
    };
  }
  if (row?.kind === "binary") {
    return { kind: "binary", sizeBefore: readFinite(row.sizeBefore), sizeAfter: readFinite(row.sizeAfter) };
  }
  return { kind: "unmeasured" };
}

function readHunk(row: Row): ShareHunk | null {
  const oldStart = readFinite(row.oldStart);
  const newStart = readFinite(row.newStart);
  if (oldStart === null || newStart === null || oldStart < 0 || newStart < 0 || !Array.isArray(row.lines)) return null;
  return {
    oldStart,
    oldLines: readCount(row.oldLines),
    newStart,
    newLines: readCount(row.newLines),
    lines: row.lines.filter((line): line is string => typeof line === "string"),
  };
}

function readHunkList(value: unknown): ShareHunk[] | null {
  if (!Array.isArray(value)) return null;
  const hunks = readRows(value, readHunk);
  return value.length > 0 && hunks.length === 0 ? null : hunks;
}

export function readSendView(row: Row): ShareSendView | null {
  const sendId = readId(row.sendId);
  const direction = readOneOf(["sent", "received"] as const, row.direction);
  if (!sendId || !direction) return null;
  const sender = asRow(row.sender) ?? {};
  const requester = asRow(row.requester);
  return {
    sendId,
    filename: readString(row.filename),
    direction,
    sender: {
      participantId: readString(sender.participantId),
      name: readString(sender.name),
      installation: readStringOrNull(sender.installation),
      self: readBoolean(sender.self),
    },
    recipients: Array.isArray(row.recipients)
      ? readRows(row.recipients, (item) => {
          const participantId = readId(item.participantId);
          return participantId ? { participantId, name: readString(item.name), outcome: readString(item.outcome) } : null;
        })
      : null,
    requester: requester ? { name: readString(requester.name) } : null,
    note: readString(row.note),
    details: readDetails(row.details),
    hunkList: readHunkList(row.hunkList),
    sha256: readString(row.sha256),
    builtOnSha256: readStringOrNull(row.builtOnSha256),
    size: readFinite(row.size),
    state: readOneOf(SHARE_SEND_STATES, row.state),
    createdAt: readFinite(row.createdAt),
    sync: readOneOf(SHARE_SYNC_STATES, row.sync),
  };
}

export function readCopyState(row: Row): ShareCopyState | null {
  const filename = readId(row.filename);
  if (!filename) return null;
  const copy = asRow(row.copy);
  const sha256 = copy ? readId(copy.sha256) : null;
  return { filename, copy: sha256 && copy ? { sha256, size: readFinite(copy.size) } : null };
}

export type ShareSendOutcome = { participantId: string; outcome: string; reason: string | null };

export function readSendOutcomes(answer: unknown): ShareSendOutcome[] {
  return readRows(asRow(answer)?.recipients, (row) => {
    const participantId = readId(row.participantId);
    return participantId
      ? { participantId, outcome: readString(row.outcome), reason: readStringOrNull(row.reason) }
      : null;
  });
}
