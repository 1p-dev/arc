/**
 * The answer a share token this instance does not know gives, and why it has to
 * be remembered rather than minted.
 *
 * `pair/request` answers a stranger the same four fields whether or not the
 * token they presented names anything. It started as an EXISTENCE ORACLE on
 * agent ids: a 409 for an unpublished id and a 200 for a published one told
 * anybody, one probe per guessable word, exactly which agents an instance
 * publishes. The shape matched after the first fix. The BEHAVIOUR did not, and
 * that was a second oracle nobody had looked for: a real publication DEDUPS, so
 * the same signed body sent twice comes back with the same `requestId` and the
 * same `expiresAtMs`, while a decoy minted fresh values every time. Two
 * identical probes, well inside the rate limit, and stable values meant
 * published. Measured by the independent review of the key binding:
 * `publishedRequestIdStable true / decoyRequestIdStable false`, and the same
 * for the expiry. (Wire 3's reply also carried an ephemeral key, which went
 * with the short authenticated string under pairing wire 4.)
 *
 * THE ORACLE IT ORIGINALLY CLOSED IS LARGELY GONE, and this stays anyway. A
 * request is addressed by a 256-bit share token now, so there is nothing left
 * to enumerate by guessing. What remains is the case this still answers
 * honestly: a link that was ROTATED, whose former holder would otherwise learn
 * from the refusal alone that the operator had revoked it, and any token a
 * person mistypes. Keeping the decoy costs a map and removes a class of
 * reasoning about who may probe what.
 *
 * So a decoy is remembered for as long as the real row it is imitating would
 * have lived, keyed on the same pair the real dedup is keyed on: the caller's
 * key and the share token they presented (by fingerprint, because a token is a
 * secret and a map key is not a place for one). A repeat gets what the first probe
 * got; a probe after the window gets a fresh one, exactly as a real request
 * that expired and was asked for again does.
 *
 * IN MEMORY AND BOUNDED, deliberately. A real request costs this instance a
 * database row and a decoy costs it nothing on disk, which is the point of it
 * being a decoy. The route is unauthenticated, so the table is capped and the
 * oldest entries go first; the rate limiter is what bounds how fast a stranger
 * can reach it, and this is what bounds what they can leave behind. Restarting
 * the instance forgets them, which reads from outside like the expiry the real
 * row has.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { A2A_PAIRING_CODE_TTL_MS } from "../pairing-code.js";
import { a2aShareTokenFingerprint } from "../share-token.js";

/** What the reply to `pair/request` carries beyond the caller's own agent id. */
export type A2aPairingDecoy = {
  requestId: string;
  expiresAtMs: number;
  /**
   * An agent id for an agent that does not exist.
   *
   * A real reply carries the host's own id for the agent behind the token --
   * the requester needs it to address the protocol endpoint -- so an empty
   * string or the token echoed back would be the tell the 409 used to be. It is
   * minted once and remembered with the rest, so two probes agree.
   *
   * WHAT THIS DOES NOT HIDE, said plainly: somebody who held the link BEFORE it
   * was rotated already knows the real id, and will see a different one. They
   * also read `unknown` from the status call, which tells them the same thing.
   * A rotation is meant to stop a forwarded link working, not to conceal from
   * its former holder that it stopped.
   */
  hostAgentId: string;
};

/**
 * How many (key, agent) pairs are remembered at once.
 *
 * A stranger gets ten requests a minute per address and a decoy lives ten
 * minutes, so a hundred entries is what one address can hold open. This is
 * several addresses' worth and a few hundred kilobytes at most.
 */
const MAX_REMEMBERED = 512;

const decoys = new Map<string, A2aPairingDecoy>();

function keyFor(requesterKeyId: string, shareToken: string): string {
  // The FINGERPRINT, never the token: a table keyed on the secret is a table
  // that hands the link to anything that can read this process's memory, for no
  // benefit over a hash. `\0` written as an escape rather than as a literal NUL
  // byte, which is what it was: a source file with a raw NUL in it reads as
  // binary to `grep`, so every search for a symbol in this file came back empty.
  return `${requesterKeyId}\0${a2aShareTokenFingerprint(shareToken)}`;
}

/**
 * An id that could be an agent's and is not.
 *
 * Lower-case hex, which is a shape `normalizeAgentId` produces, at a length
 * real ids reach. Random rather than derived from the token, so nothing about
 * the token can be read back out of it.
 */
function mintDecoyAgentId(): string {
  return randomBytes(5).toString("hex");
}

/**
 * The decoy for this caller and this share token, minted once and kept.
 *
 * `now` is injected so a test can walk past the window without waiting ten
 * minutes for it, which is the reason expiry is pinned with a clock everywhere
 * else in this feature.
 */
export function a2aPairingDecoyFor(params: {
  requesterKeyId: string;
  shareToken: string;
  now?: () => number;
}): A2aPairingDecoy {
  const at = (params.now ?? Date.now)();
  const key = keyFor(params.requesterKeyId, params.shareToken);

  const remembered = decoys.get(key);
  if (remembered && remembered.expiresAtMs > at) {
    // Re-inserted so the eviction order below is least-recently-used rather
    // than oldest-minted: a caller still probing is a caller still being told
    // the same thing.
    decoys.delete(key);
    decoys.set(key, remembered);
    return remembered;
  }

  const minted: A2aPairingDecoy = {
    requestId: randomUUID(),
    expiresAtMs: at + A2A_PAIRING_CODE_TTL_MS,
    hostAgentId: mintDecoyAgentId(),
  };
  decoys.delete(key);
  decoys.set(key, minted);
  pruneDecoys(at);
  return minted;
}

/** Drop what has expired, then the oldest, until the table is inside its cap. */
function pruneDecoys(at: number): void {
  for (const [key, decoy] of decoys) {
    if (decoy.expiresAtMs <= at) {
      decoys.delete(key);
    }
  }
  while (decoys.size > MAX_REMEMBERED) {
    const oldest = decoys.keys().next();
    if (oldest.done) {
      return;
    }
    decoys.delete(oldest.value);
  }
}

/** For a test that wants the next case to start from an empty table. */
export function resetA2aPairingDecoysForTests(): void {
  decoys.clear();
}
