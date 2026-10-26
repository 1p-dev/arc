import { getAgentAvatarUrl } from "@/lib/agentAvatar";

/**
 * A member's picture is drawn only from a path this instance serves (D25:
 * fetched server-side into the local avatar cache after approval, finding 14):
 * one leading `/`, not `//`, no backslash, no scheme. Anything else, an
 * `https:` or `data:` URL included, falls back to the generated face, so a
 * peer can never make this page fetch from an address it chose.
 */
export function safeShareAvatarPath(url: string | null | undefined): string | null {
  if (typeof url !== "string" || url.length === 0 || url.length > 1024) return null;
  if (!url.startsWith("/") || url.startsWith("//") || url.includes("\\") || /[\s:]/.test(url)) return null;
  return url;
}

/** The face's URL: the member's served picture, or the generated face from their participant id. */
export function shareMemberFaceUrl(member: { participantId: string; displayName: string; avatarUrl: string | null }): string {
  const avatarUrl = safeShareAvatarPath(member.avatarUrl);
  return getAgentAvatarUrl({
    id: `share-member-${member.participantId}`,
    name: member.displayName,
    identity: { name: member.displayName, ...(avatarUrl ? { avatarUrl } : {}) },
  });
}
