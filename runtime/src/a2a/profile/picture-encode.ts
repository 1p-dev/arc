/**
 * Making a picture safe to keep and serve from this instance's own origin.
 *
 * ONE PIPELINE FOR EVERY PICTURE THE SHARED STORE HOLDS (`avatar-store.ts`):
 * a peer's picture fetched by `fetch.ts` (a share card, the face of an agent
 * speaking in a hosted chat), and a contact's picture the operator uploads on
 * the Contacts page (`flowdown/runtime/contact-avatar.ts`). Both end up served
 * from `/__avatars__/shared/...`, so both take the same sniff and the same
 * re-encode, and neither may keep a byte it was sent.
 *
 * A module of its own so the upload does not import the outbound fetch, the
 * guard and the share-card reader only to reach two functions.
 */

import { PEER_PICTURE_MAX_EDGE } from "../../agents/avatar-sizes.js";
import { encodeAvatarWebp } from "../../branding/transcode.js";
import { A2A_SHARED_AVATAR_TYPES, type A2aSharedAvatarType } from "./avatar-store.js";

/**
 * What these bytes actually are, from the bytes.
 *
 * SNIFFED, NOT TRUSTED. A `content-type` header is a claim by the party whose
 * bytes are in question, and this runtime is about to store the result and
 * serve it from its OWN origin -- which is exactly the arrangement where a file
 * that is not what it says it is becomes a stored cross-site scripting hole. So
 * the magic numbers decide, the allowlist is three raster formats, and anything
 * else is no picture at all. No SVG, which is a scriptable document; no GIF,
 * because nothing needs an animated face and every format admitted is another
 * decoder a stranger's bytes reach.
 */
export function sniffA2aPictureType(bytes: Buffer): A2aSharedAvatarType | null {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(png)) {
    return A2A_SHARED_AVATAR_TYPES[0];
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return A2A_SHARED_AVATAR_TYPES[1];
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return A2A_SHARED_AVATAR_TYPES[2];
  }
  return null;
}

export type A2aPictureEncodeResult =
  | { ok: true; picture: { bytes: Buffer; type: A2aSharedAvatarType } }
  | { ok: false; reason: "not_an_image" | "not_transcodable"; detail?: string };

/**
 * Sniff, then re-encode: the bytes the shared store may keep, or why not.
 *
 * `maxEdge` is the bound the re-encode resizes to, and it DEFAULTS TO THE PEER
 * SIZE: what leaves this installation or is served without sign-in stays at
 * `PEER_PICTURE_MAX_EDGE`, so a caller that forgets the argument cannot make a
 * stranger's bytes, a contact's picture or the operator's own photo (which is
 * named to every peer and share member) grow. Only an agent's own picture, kept
 * for this installation's pages, asks for `AGENT_PICTURE_MAX_EDGE`
 * (`flowdown/runtime/agent-card-picture.ts`; `avatar-sizes.ts` says why there
 * are two). A picture is never enlarged.
 */
export async function encodeA2aSharedPicture(
  bytes: Buffer,
  maxEdge: number = PEER_PICTURE_MAX_EDGE,
): Promise<A2aPictureEncodeResult> {
  if (!sniffA2aPictureType(bytes)) {
    return { ok: false, reason: "not_an_image" };
  }
  // RE-ENCODED, NOT STORED AS SENT, and the sniff above is only the cheap
  // rejection in front of it.
  //
  // Eight magic bytes say what a file CLAIMS to start as and nothing about the
  // rest of it. Two things walk straight past a signature check: a POLYGLOT,
  // whose first eight bytes are a PNG header and whose remainder is anything at
  // all; and a DECOMPRESSION BOMB, a well-formed PNG under the cap whose header
  // declares 65535x65535 and decodes to roughly 17 GB. Nothing on this runtime
  // decodes the bytes -- they are stat-ed and served -- so the instance is
  // safe; the operator's own BROWSER is what pays, which is the worst place for
  // the cost to land because it is the one place nobody is watching for it.
  //
  // `encodeAvatarWebp` is the same transform every agent avatar in this product
  // is saved through (`agents/avatar-upload.ts`), so this is the reuse the
  // brief asked for rather than a second image pipeline: it decodes, refuses
  // anything past sharp's own pixel limit, turns the picture upright, resizes
  // to the bound and re-encodes as full-color WebP. The remainder of a
  // polyglot does not survive a re-encode, and a bomb never gets past the
  // decode. A picture that will not transcode is simply no picture: this is a
  // face, and dropping it costs a generated one.
  //
  // WEBP, NOT THE PALETTE PNG IT WAS. The old transform quantized to 256 colors,
  // which bands a face, and was kept at 250 px, which every card on the Agents
  // page then stretched (`agents/avatar-sizes.ts`).
  let normalized: Buffer;
  try {
    normalized = await encodeAvatarWebp(bytes, maxEdge);
  } catch (error) {
    return { ok: false, reason: "not_transcodable", detail: error instanceof Error ? error.message : String(error) };
  }
  // WebP whatever arrived, because that is what the transform emits.
  return { ok: true, picture: { bytes: normalized, type: A2A_SHARED_AVATAR_TYPES[2] } };
}
