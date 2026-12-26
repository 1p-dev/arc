/**
 * The arrivals whose note is on its way into a chat: steered and not yet read, or queued behind the running turn. The
 * row says `entry_written` only once the note is there, so a note lost with the process is announced again at boot;
 * until then these count as written for this process.
 */

import type { ShareSendRecord } from "../sends.js";

type NoteOf = Pick<ShareSendRecord, "shareLocalId" | "senderParticipantId" | "sendId" | "filename">;

const underway = new Map<string, NoteOf>();

function keyOf(send: NoteOf): string {
  return `${send.shareLocalId}:${send.senderParticipantId}:${send.sendId}`;
}

export function noteUnderway(send: NoteOf): void {
  underway.set(keyOf(send), send);
}

export function noteSettled(send: NoteOf): void {
  underway.delete(keyOf(send));
}

export function isNoteUnderway(send: NoteOf): boolean {
  return underway.has(keyOf(send));
}

/** How many notes of one member's sends of one document are on their way. */
export function notesUnderwayFor(shareLocalId: string, senderParticipantId: string, filename: string): number {
  return [...underway.values()].filter(
    (send) =>
      send.shareLocalId === shareLocalId &&
      send.senderParticipantId === senderParticipantId &&
      send.filename === filename,
  ).length;
}

/** The sends in these shares a turn that starts now has not been told of. */
export function sendIdsUnderway(shareLocalIds: readonly string[]): string[] {
  return [...underway.values()].filter((send) => shareLocalIds.includes(send.shareLocalId)).map((send) => send.sendId);
}

/** The members of this share with a note on its way. */
export function participantsWithNotesUnderway(shareLocalId: string): string[] {
  return [...underway.values()]
    .filter((send) => send.shareLocalId === shareLocalId)
    .map((send) => send.senderParticipantId);
}

/** For tests: a new process holds none. */
export function resetNotesUnderwayForTests(): void {
  underway.clear();
}
