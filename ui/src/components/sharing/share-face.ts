import { resolveAvatarRef } from "@/lib/agentAvatar";

/**
 * A member's picture is drawn only from a path this instance serves (D25:
 * fetched server-side into the local avatar cache after approval, finding 14):
 * one leading `/`, not `//`, no backslash, no scheme. Anything else, an
 * `https:` or `data:` URL included, falls back to the initials face, so a peer
 * can never make this page fetch from an address it chose.
 */
export function safeShareAvatarPath(url: string | null | undefined): string | null {
  if (typeof url !== "string" || url.length === 0 || url.length > 1024) return null;
  if (!url.startsWith("/") || url.startsWith("//") || url.includes("\\") || /[\s:]/.test(url)) return null;
  return url;
}

/**
 * The member's served picture as a URL this page can load (the gateway's
 * address added on the dev origin, `resolveAvatarRef`), or null when they have
 * none: the face is then their initials, never a generated face, which would
 * pass for a picture of somebody in particular.
 */
export function shareMemberPictureUrl(member: { avatarUrl: string | null }): string | null {
  return resolveAvatarRef(safeShareAvatarPath(member.avatarUrl)) ?? null;
}

/** Up to two initials of a name, as the operator's own card draws them. */
export function shareInitials(name: string): string {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word[0]?.toUpperCase() ?? "")
    .slice(0, 2)
    .join("");
  return initials || "?";
}
