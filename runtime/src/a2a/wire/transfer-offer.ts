/**
 * A set of files on offer, as ONE standard A2A file part.
 *
 * THE PART IS ORDINARY AND THE OFFER IS OPAQUE. `url` is the set's manifest
 * address and `mediaType` is what that address answers with, so a general A2A
 * client reads a valid `FileWithUri` it simply cannot fetch (every request to
 * it is signed by a paired peer). The instance transfer component's offer rides
 * beside it, whole, as the `transfer` member under the one key Player One writes into
 * a metadata bag.
 *
 * CARRIED AS `unknown`, IN BOTH DIRECTIONS. Nothing here or in the transport
 * reads a field of the offer: the component's `accept()` is its only validator,
 * and a second, partial reader is how two halves come to disagree about what a
 * valid offer is. A part with no `transfer` member is not an offer and is
 * answered `undefined`, which a caller treats as "an ordinary file part".
 *
 * NO NAME ANYBODY TYPED. The part's `filename` is a constant: a set's file
 * names live in its manifest, which only the paired peer can fetch, and never
 * in a message.
 *
 * REUSE. `A2A_PLAYER_ONE_METADATA_KEY`. New mechanism count: zero.
 */

import { A2A_PLAYER_ONE_METADATA_KEY, readA2aEnvelopeBag } from "./metadata-key.js";

/** What the manifest address answers with. */
export const A2A_TRANSFER_OFFER_MEDIA_TYPE = "application/json";

/** The part's display name. Constant: see the header. */
export const A2A_TRANSFER_OFFER_FILENAME = "player-one-transfer-manifest.json";

/** One offer as a file part, in the SDK's JSON. `offer` is the component's own value, untouched. */
export function a2aTransferOfferPartJson(offer: { manifestUrl: string }): Record<string, unknown> {
  return {
    filename: A2A_TRANSFER_OFFER_FILENAME,
    mediaType: A2A_TRANSFER_OFFER_MEDIA_TYPE,
    url: offer.manifestUrl,
    metadata: { [A2A_PLAYER_ONE_METADATA_KEY]: { transfer: offer } },
  };
}

/** The offer a part's metadata carries, exactly as it arrived, or undefined when it carries none. */
export function readA2aWireTransferOffer(metadata: unknown): unknown {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return undefined;
  }
  const namespaced = readA2aEnvelopeBag(metadata as Record<string, unknown>);
  if (!namespaced || typeof namespaced !== "object" || Array.isArray(namespaced)) {
    return undefined;
  }
  const offer = (namespaced as Record<string, unknown>).transfer;
  return offer === undefined || offer === null ? undefined : offer;
}
