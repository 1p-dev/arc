// Pop-in bounce for avatars that JUST appeared -- a new message landing, a
// fresh subagent bubble, a new agent card -- and never for history mounting
// on page load / chat open. The gate is the item's own timestamp: only items
// created within the last few seconds get the class, so remounting old
// content stays still. The animation is transform+opacity only (the <img>
// box is laid out normally), so surrounding layout never shifts.
//
// The class is evaluated at render time; once the item ages past the window
// a later re-render simply drops the class, which is a no-op after the
// animation has finished.
const FRESH_MS = 5_000;

/** `"animate-avatar-pop"` when the timestamp is fresh, else `""`. */
export function avatarPopClass(createdAt: Date | string | number | null | undefined): string {
  if (createdAt == null) return "";
  const t =
    createdAt instanceof Date ? createdAt.getTime()
    : typeof createdAt === "number" ? createdAt
    : Date.parse(createdAt);
  if (Number.isNaN(t)) return "";
  return Date.now() - t < FRESH_MS ? "animate-avatar-pop" : "";
}
