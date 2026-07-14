// Pop-in bounce for avatars that JUST appeared -- a new message landing, a
// fresh subagent bubble, a new agent card -- and never for history mounting
// on page load / chat open. The gate is the item's own timestamp: only items
// created within the last fraction of a second get the class, so remounting old
// content stays still. The animation is transform+opacity only (the <img>
// box is laid out normally), so surrounding layout never shifts.
//
// The class is evaluated at render time; once the item ages past the window
// a later re-render simply drops the class, which is a no-op after the
// animation has finished.
// The animation itself lasts 350ms. A 750ms arrival window leaves enough room
// for the first paint, but expires before later tool-call updates can remount
// the same turn and replay the avatar bounce.
export const AVATAR_POP_FRESH_MS = 750;

/** `"animate-avatar-pop"` when the timestamp is fresh, else `""`. */
export function avatarPopClass(createdAt: Date | string | number | null | undefined): string {
  if (createdAt == null) return "";
  const t =
    createdAt instanceof Date ? createdAt.getTime()
    : typeof createdAt === "number" ? createdAt
    : Date.parse(createdAt);
  if (Number.isNaN(t)) return "";
  return Date.now() - t < AVATAR_POP_FRESH_MS ? "animate-avatar-pop" : "";
}
