/**
 * The profile an operator writes FOR A SHARE, and the card it becomes.
 *
 * THE RULING THIS IMPLEMENTS (operator, 2026-09-20). A person who opens a share
 * link should see a nicely formatted card with a picture and a light
 * description -- and that profile is "part of the share done for that share by
 * the operator or agent, not from the remote system's agent info that the
 * remote operator is familiar with". So this is a small, separate, authored
 * thing. It is never derived from the agent's system prompt, its skills, its
 * tools, its model, its workspace or the name its owner uses for it privately;
 * a field left empty shows a neutral default, which is the whole reason
 * `A2A_NEUTRAL_SHARE_NAME` exists rather than a fallback to `hostAgentId`.
 *
 * The one exception is the picture, and it is the ruling's own: the agent's
 * existing avatar is the DEFAULT face for the share, because that is the face
 * the operator already chose for it, and the publish step shows exactly what
 * will be disclosed before the link exists.
 *
 * TWO SHAPES, AND THE DIFFERENCE MATTERS.
 *
 *   `A2aShareCardBody`  what crosses the wire at `/__a2a__/share/<token>`.
 *                       Whether there is a picture, never where it is: see
 *                       below.
 *   `A2aShareCard`      what the runtime hands the UI. A local path, a name
 *                       that is always present, and whether the fetch worked.
 *
 * NO URL CROSSES, WHICH IS STRONGER THAN VALIDATING ONE. An earlier draft had
 * the card carry the picture's URL and the importing runtime check it. A URL a
 * peer supplies is a destination somebody has to keep deciding about -- is it
 * the same host, is it still the same host after a redirect, is it a redirect
 * to a metadata service -- and every one of those decisions is a chance to get
 * it wrong later. The card says `picture: true` and nothing else; the importing
 * side derives `/__a2a__/share/<token>/picture` from the origin ITS OWN PERSON
 * pasted. There is then no peer-supplied destination anywhere in this feature.
 */

import {
  A2A_DISPLAY_NAME_MAX_CHARS,
  A2A_SHARE_DESCRIPTION_MAX_CHARS,
  readA2aDisplayName,
  readA2aShareDescription,
} from "../peer-text.js";
import { readA2aPictureVersion } from "./picture-version.js";

export { A2A_DISPLAY_NAME_MAX_CHARS, A2A_SHARE_DESCRIPTION_MAX_CHARS };

/**
 * The version of the card body.
 *
 * Its own integer rather than the pairing wire's: the card is fetched by a
 * browser-driven paste long before any pairing exists, and an instance that
 * cannot read a newer card should still be able to pair. A body whose version
 * this build does not know reads as no card at all, which is the neutral card,
 * which is an outcome the page already handles.
 */
export const A2A_SHARE_CARD_VERSION = 1;

/**
 * What a card shows when its operator wrote nothing, and what an unknown token
 * answers with.
 *
 * The two being the same string is deliberate and is what makes a revoked link
 * indistinguishable from a link whose operator left the profile empty.
 */
export const A2A_NEUTRAL_SHARE_NAME = "A shared agent";

/** What the publishing instance serves. */
export type A2aShareCardBody = {
  v: number;
  /** Always present: the neutral name when the operator wrote none. */
  displayName: string;
  description?: string;
  /** Whether `/__a2a__/share/<token>/picture` will answer with an image. */
  picture: boolean;
  /**
   * Which picture that is (`picture-version.ts`), only with `picture: true`. A
   * refresh whose kept copy has this version fetches no picture; a different
   * one replaces the copy. Optional: an older instance sends none, and every
   * refresh fetches the picture, as before.
   */
  pictureVersion?: string;
};

/** What the runtime hands the UI, on either side of a share. */
export type A2aShareCard = {
  displayName: string;
  description?: string;
  /**
   * A path on THIS instance, or absent.
   *
   * Always same-origin and always beginning with a slash, because the browser
   * must never be handed a peer's address (`ui/src/lib/remoteAuthorPresentation.ts`
   * refuses an absolute one, and this is the half that makes a local one
   * available).
   */
  avatarPath?: string;
  /**
   * False when the other instance could not be reached or answered with
   * something this build cannot read.
   *
   * The page still shows the card and still offers "ask for access": a link
   * that cannot be previewed is very often a perfectly good link behind a slow
   * network, and refusing to let somebody ask would be a worse answer than an
   * honest neutral card.
   */
  fetched: boolean;
};

/** The neutral card, for an empty profile, an unknown token or a failed fetch. */
export function neutralA2aShareCard(options?: { fetched?: boolean }): A2aShareCard {
  return { displayName: A2A_NEUTRAL_SHARE_NAME, fetched: options?.fetched ?? false };
}

/**
 * Build the body this instance serves for one publication.
 *
 * Sanitized here as well as at the point it was stored, because "bounded and
 * sanitised before it is stored or shown" is two obligations and a row written
 * by an older build is exactly the case the second one is for.
 */
export function buildA2aShareCardBody(profile: {
  displayName?: string;
  description?: string;
  picture: boolean;
  pictureVersion?: string;
}): A2aShareCardBody {
  const displayName = readA2aDisplayName(profile.displayName);
  const description = readA2aShareDescription(profile.description);
  const pictureVersion = profile.picture ? readA2aPictureVersion(profile.pictureVersion) : undefined;
  return {
    v: A2A_SHARE_CARD_VERSION,
    displayName: displayName ?? A2A_NEUTRAL_SHARE_NAME,
    ...(description ? { description } : {}),
    picture: profile.picture,
    ...(pictureVersion ? { pictureVersion } : {}),
  };
}

/**
 * Read a card body somebody else served, or null.
 *
 * TOTAL AND DEFAULT-DENY. A version this build does not know, a missing name, a
 * name that will not pass the peer-text rule, a `picture` that is not a
 * boolean: all of them are null, and null is the neutral card. Nothing here
 * half-succeeds, because a card assembled from the readable half of somebody's
 * JSON is a card that says something nobody wrote.
 */
export function readA2aShareCardBody(value: unknown): A2aShareCardBody | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const row = value as Record<string, unknown>;
  if (row.v !== A2A_SHARE_CARD_VERSION) {
    return null;
  }
  const displayName = readA2aDisplayName(row.displayName);
  if (!displayName) {
    return null;
  }
  if (typeof row.picture !== "boolean") {
    return null;
  }
  // A description that will not pass the rule is DROPPED rather than refusing
  // the whole card: the name and the picture are still this operator's words,
  // and losing them over a description is a worse answer than showing a card
  // without one.
  const description = readA2aShareDescription(row.description);
  // A version that will not read is dropped the same way: the picture is then
  // fetched on a refresh, which is what an older card asks for anyway.
  const pictureVersion = row.picture ? readA2aPictureVersion(row.pictureVersion) : undefined;
  return {
    v: A2A_SHARE_CARD_VERSION,
    displayName,
    ...(description ? { description } : {}),
    picture: row.picture,
    ...(pictureVersion ? { pictureVersion } : {}),
  };
}
