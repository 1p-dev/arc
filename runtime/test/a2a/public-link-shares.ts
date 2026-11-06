/**
 * A public link as the e2e journeys drive it: a share of kind `agent`
 * (private-repo/1p/plans/shared-documents/ D29), made and managed through `shares.*` on a
 * person's own connection, because opening and widening one is a person's act
 * or an approved card's (security review finding 6). Narrowing (suspend,
 * rotate, end) works from any operator connection; the journeys use the
 * person's for all of it, as the page does.
 */

import { personRpc } from "./person-client.js";
import type { PlayerOneInstance } from "./player-one-instance.js";

type ShareAnswer = { ok?: boolean; code?: string; message?: string; link?: string; share?: { shareId?: string } };

export type OpenedPublicLink = { shareId: string; link: string };

function refused(what: string, answer: ShareAnswer): Error {
  return new Error(`${what} was refused: ${answer.code ?? "no code"} ${answer.message ?? ""}`.trim());
}

/** Open a published sandboxed agent to anyone, with the terms the operator chose. */
export async function openPublicLink(
  instance: PlayerOneInstance,
  params: { publicationId: string; terms?: Record<string, unknown> },
): Promise<OpenedPublicLink> {
  const opened = await personRpc<ShareAnswer>(instance, "shares.create", {
    kind: "agent",
    publicationId: params.publicationId,
    ...(params.terms ? { terms: params.terms } : {}),
  });
  if (opened.ok !== true || !opened.link || !opened.share?.shareId) {
    throw refused("opening the public link", opened);
  }
  return { shareId: opened.share.shareId, link: opened.link };
}

/** Change a live link: a cap, the allowlist, the notice, or `suspended`. */
export async function changePublicLink(
  instance: PlayerOneInstance,
  shareId: string,
  agent: Record<string, unknown>,
): Promise<void> {
  const changed = await personRpc<ShareAnswer>(instance, "shares.update", { shareId, agent });
  if (changed.ok !== true) {
    throw refused("changing the public link", changed);
  }
}

/** A new address; the old one dies and its conversations end. */
export async function rotatePublicLink(instance: PlayerOneInstance, shareId: string): Promise<string> {
  const rotated = await personRpc<ShareAnswer>(instance, "shares.rotate", { shareId });
  if (rotated.ok !== true || !rotated.link) {
    throw refused("rotating the public link", rotated);
  }
  return rotated.link;
}

/** End the link for good: its grant is revoked and its share deleted. */
export async function endPublicLink(instance: PlayerOneInstance, shareId: string): Promise<void> {
  const ended = await personRpc<ShareAnswer>(instance, "shares.end", { shareId });
  if (ended.ok !== true) {
    throw refused("ending the public link", ended);
  }
}
