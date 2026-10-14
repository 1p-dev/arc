/**
 * The single key Player One writes into an A2A metadata bag, and its only owner.
 *
 * A one-line module looks like ceremony until you count who needs this fact and
 * what they would otherwise have to import to get it. Three kinds of caller:
 *
 *   the WRITERS and READERS of the envelope (`envelope.ts`) and of a file
 *   set's offer (`transfer-offer.ts`), which put things under it;
 *
 *   the OPEN ROUTE, which deletes it from a stranger's body before anything
 *   parses that body for meaning -- and which must provably not reach the
 *   envelope reader, because an anonymous caller controls the whole request and
 *   an author read out of it becomes a named person in the operator's chat.
 *
 * Before this module the key lived in `envelope.ts`, so the open route could not
 * import it without dragging the reader it must not reach into its own module
 * graph, and it had the string written out twice instead. That is the silent
 * failure the strip exists to prevent, wearing the strip's own clothes: change
 * the key in its owner and the strip goes on deleting a key nothing writes, with
 * nothing throwing and no test failing unless one thought to pin the literal.
 *
 * It also broke a second edge that was costing more than it looked. The
 * per-file part metadata reader (since removed) imported the key from
 * `envelope.ts`, which put the envelope reader in the VALUE graph of
 * `transport/sdk-mapping.ts` -- the module that turns SDK parts into text,
 * which every route needs and which has nothing to do with reading a Player One
 * envelope. Same class of defect as
 * `http/request-url.ts` importing through `service.ts`'s re-export: a
 * convenience import that moved a whole subsystem into somewhere it did not
 * belong.
 *
 * What it does NOT break, so nobody reads more into this than is true:
 * `sdk-mapping.ts` still reaches `envelope.ts` through `transport/types.ts`, by
 * `import type` on both hops. That edge is erased at compile time and can run
 * nothing, and `open/route-graph.test.ts` names it rather than ignoring it.
 */

import { LEGACY_A2A_METADATA_KEY } from "../../canon/legacy-names.js";

/** The single key Player One writes into an A2A metadata bag. */
export const A2A_PLAYER_ONE_METADATA_KEY = "player-one.a2a";

/**
 * Every key a Player One envelope can arrive under: this build's, and the one
 * a peer still on an older build writes (ruling 45). Every strip deletes all
 * of them, because a reader that accepts the old key would otherwise let a
 * stranger slip an envelope past a strip that only knows the new one.
 */
export const A2A_ENVELOPE_METADATA_KEYS = [A2A_PLAYER_ONE_METADATA_KEY, LEGACY_A2A_METADATA_KEY] as const;

/** The envelope bag in a metadata object, under this build's key or else an older build's. */
export function readA2aEnvelopeBag(metadata: Record<string, unknown>): unknown {
  return metadata[A2A_PLAYER_ONE_METADATA_KEY] ?? metadata[LEGACY_A2A_METADATA_KEY];
}

/** Delete every envelope key from a metadata object. */
export function deleteA2aEnvelopeBags(metadata: Record<string, unknown>): void {
  for (const key of A2A_ENVELOPE_METADATA_KEYS) {
    delete metadata[key];
  }
}

/**
 * The envelope version this build emits under the key. Owned here beside the
 * key, and re-exported by `envelope.ts`, for the same reason the key is: the
 * open route writes its reply's author (`reply-author.ts`) and must not reach
 * the envelope reader to learn the number.
 */
export const A2A_PLAYER_ONE_WIRE_VERSION = 1;
