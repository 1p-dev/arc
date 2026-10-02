/**
 * A direct peer the channel could not verify: a message that claims a
 * correspondent's address (an email whose From failed its sender check) but
 * cannot prove it. Its peer id is the claimed one behind this prefix, so it
 * routes to the same agent the claimed correspondent's binding names
 * (`resolveAgentRoute` treats the claimed peer as its parent) while keeping a
 * session, a delivery thread and a transcript of its own, never the claimed
 * correspondent's.
 */
export const UNVERIFIED_PEER_PREFIX = "unverified:";

export function unverifiedPeerId(claimedId: string): string {
  return `${UNVERIFIED_PEER_PREFIX}${claimedId}`;
}

/** The id an unverified peer claims, or null when `peerId` is not an unverified peer. */
export function claimedPeerId(peerId: string | null | undefined): string | null {
  const id = (peerId ?? "").trim();
  if (!id.toLowerCase().startsWith(UNVERIFIED_PEER_PREFIX)) {
    return null;
  }
  const claimed = id.slice(UNVERIFIED_PEER_PREFIX.length).trim();
  return claimed || null;
}
