/**
 * The small marker a chat list row carries for a chat other instances are in:
 * `shared` with one other side, `team` with two or more (a team room).
 *
 * DERIVED, NOT A COLUMN. The catalogue row stores `participantCount`, a mirror
 * of the session entry's participants written only when they change
 * (`a2a/conversation/participants.ts`), and this reads it, the way a helper is
 * `depth > 0` rather than a flag beside the depth: two stored facts could
 * disagree, one cannot. A leaf, so the sidebar's query module and the chat
 * catalogue share it without either importing the other.
 */

export type SessionRoom = "shared" | "team";

export function sessionRoomOf(participantCount: number): SessionRoom | null {
  if (participantCount >= 2) {
    return "team";
  }
  return participantCount === 1 ? "shared" : null;
}
