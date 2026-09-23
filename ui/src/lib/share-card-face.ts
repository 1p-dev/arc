import type { A2aShareCard as A2aShareCardData } from "@/lib/a2a-connections";

/** As much of a roster row as a face needs. A whole row is fine. */
export type ShareCardAgent = {
  id: string;
  name?: string;
  identity?: { avatarUrl?: string; emoji?: string; name?: string } | null;
};

/**
 * Who `lib/agentAvatar.ts` is asked to draw for a card.
 *
 * WITH A LOCAL AGENT, that agent: its own picture, and without one the same
 * generated face (or brand mark) every other surface falls back to, because the
 * seed is its id on this instance. The roster's path comes first and the card's
 * second, which are the same file for an import; the card's covers the moment
 * before the roster has answered.
 *
 * WITHOUT ONE, the card's imported picture, and failing that a face seeded on
 * the NAME and never on an agent id.
 *
 * Both paths go through `isLocallyServedPath`, the agent's included: a roster
 * row's `avatarUrl` is a path this runtime built, and this is what keeps the
 * `<img>` same-origin if that ever stops being true.
 *
 * Its own module so the rows that name a shared agent without drawing the
 * whole card (the Connections page's approvals) ask the same rule, rather than
 * picking a face by one of their own.
 */
export function shareCardAvatarSubject(params: {
  card: A2aShareCardData;
  displayName: string;
  agent?: ShareCardAgent;
}): ShareCardAgent {
  const { card, displayName, agent } = params;
  const cardPath = isLocallyServedPath(card.avatarPath) ? card.avatarPath : undefined;
  if (agent) {
    const ownPath = agent.identity?.avatarUrl;
    return {
      id: agent.id,
      name: agent.name,
      identity: { ...agent.identity, avatarUrl: isLocallyServedPath(ownPath) ? ownPath : cardPath },
    };
  }
  return {
    id: `a2a-share:${displayName}`,
    name: displayName,
    identity: { name: displayName, ...(cardPath ? { avatarUrl: cardPath } : {}) },
  };
}

/**
 * Is this reference safe to put in an `<img src>`?
 *
 * Only a same-origin path is, and the rule is `remoteAuthorPresentation.ts`'s:
 * `getAgentAvatarUrl` passes an absolute `http(s):`, `data:` or `blob:` value
 * straight through, which for anything another instance had a hand in would be
 * a request to somebody else's host from the operator's browser. The runtime
 * only ever sends a local path here, and this is the check that keeps that true
 * if something upstream ever stops being careful.
 */
function isLocallyServedPath(value: string | undefined): value is string {
  return Boolean(value && value.startsWith("/") && !value.startsWith("//"));
}
