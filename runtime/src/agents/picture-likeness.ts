/**
 * Whether two pictures are the same picture, at whatever size and in whatever
 * encoding: a small look at each, compared pixel by pixel.
 *
 * WHY A LOOK AND NOT A DIGEST. A card records the digest of the bytes its
 * picture was made from, and the file it keeps is a re-encode of them, so the
 * file never hashes to it. The digest can also be stale: the operator's own
 * upload on the Contacts page (`flowdown/runtime/contact-avatar.ts`) changes the
 * picture and leaves the digest of the one before it. Before something is made
 * again from a shipped file because a card's digest names it, this says whether
 * the card still wears that picture, so a person's own upload is never replaced
 * by a shipped face that its stale digest happens to name
 * (`migrations/2026-11-21-agent-pictures-full-size.ts`).
 *
 * HOW. Both are turned upright, flattened onto white and squeezed (aspect
 * ignored) into the same small square of raw RGB (`sampleRgb`); one picture at
 * two sizes, or kept as a 256-color palette PNG, gives nearly the same look,
 * while another picture gives a far one. The mean difference per channel is
 * compared with a bound that sits between the two with room on both sides
 * (`picture-likeness.test.ts` pins it against the shipped pool faces: each
 * against its own 250 px palette PNG was at most 3.2 apart, and the closest two
 * different faces were 14.8 apart).
 */

import { sampleRgb } from "../branding/transcode.js";

/** The side of the square both pictures are squeezed into. */
const SAMPLE_EDGE = 48;

/** The mean difference per color channel (0 to 255) at or under which two pictures are the same one. */
export const SAME_PICTURE_MAX_MEAN_DIFFERENCE = 6;

/** The mean difference per color channel between two looks of one size. */
export function meanDifference(left: Buffer, right: Buffer): number {
  if (left.length === 0 || left.length !== right.length) {
    return Number.POSITIVE_INFINITY;
  }
  let total = 0;
  for (let at = 0; at < left.length; at += 1) {
    total += Math.abs(left[at] - right[at]);
  }
  return total / left.length;
}

/**
 * True when the two are the same picture. False when they are not, and when
 * either will not decode: no look, no match.
 */
export async function isSamePicture(left: Buffer, right: Buffer): Promise<boolean> {
  try {
    const [first, second] = await Promise.all([sampleRgb(left, SAMPLE_EDGE), sampleRgb(right, SAMPLE_EDGE)]);
    return meanDifference(first, second) <= SAME_PICTURE_MAX_MEAN_DIFFERENCE;
  } catch {
    return false;
  }
}
