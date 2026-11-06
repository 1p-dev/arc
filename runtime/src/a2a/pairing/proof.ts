/**
 * Proof of knowledge of the copied secret: what makes a pairing link that leads
 * anywhere but the intended installation FAIL TO COMPLETE.
 *
 * WHAT THIS REPLACED, AND WHY. Until pairing wire 4 the code was a short
 * authenticated string both installations DERIVED from an ephemeral exchange
 * (`sas.ts`, now gone). Whatever answered the link therefore always knew it, so
 * it proved the asking key to the OWNER's person and proved nothing to the
 * asking side: an attacker holding the link answered `approved` by itself and
 * was imported (`private-repo/1p/plans/a2a-agent-sharing/details/pairing-security-proofs.md`). It has to hold by mechanism.
 *
 * So the code is now a SECRET the asking installation mints and never sends.
 * Its person copies it to their friend; the friend enters it on their own
 * installation; and each installation proves to the other that it holds the
 * secret, with a MAC over a transcript naming everything the pairing is: both
 * identity keys AS THAT SIDE SEES THEM, the request, the share, the agent, the
 * return address, the wire and which side is speaking. A forged link never
 * learns the secret, and a middle sees different keys than the friend's
 * installation does, so neither can produce a proof the other end accepts.
 *
 * THE CONSTRUCTION IS NOT OURS. It is key confirmation with a pre-shared key:
 * NIST SP 800-56A rev. 3 section 5.9 (`MacTag = MAC(MacKey, role || ID_U ||
 * ID_V || ...)`, one tag in each direction, the role string being what stops a
 * tag being reflected), and the PSK binder of TLS 1.3 (RFC 8446 section
 * 4.2.11.2: an HMAC over the transcript under a key HKDF derives from the PSK
 * with a label). `node:crypto` only: HKDF-SHA256, HMAC-SHA256,
 * `timingSafeEqual`.
 *
 * NOT A PAKE, AND IT DOES NOT NEED TO BE ONE. A PAKE exists so a SHORT secret
 * cannot be searched offline from the messages. This secret is 150 bits
 * (`../pairing-code.ts` holds the floor and says why), so a MAC under it gives
 * a holder nothing to search, and there is still no audited JavaScript SPAKE2
 * or CPace to depend on. What the length buys is exactly what lets the ASKING
 * SIDE PROVE FIRST: its proof is on the owner's pending row when the friend
 * types, so a typo is refused there and then, and no grant ever exists without
 * a verified proof.
 *
 * EVERY FIELD IS BOUND ONCE, HERE, IN THE MAC INPUT. Not also in the key
 * derivation, not also in a label: a field bound twice is a field whose removal
 * from one place proves nothing, and each of these is held by a mutation that
 * removes it and watches one named attack succeed (`proof.test.ts`).
 *
 * WHAT IT STILL DOES NOT CLOSE, in the words the design was approved in: an
 * attacker who reads the human channel AND controls the link (or holds the link
 * and races its own request, hoping the friend enters the secret on the wrong
 * row); and a compromised endpoint. The secret is a bearer secret for ten
 * minutes, and it is as safe as the channel it travels.
 */

import crypto from "node:crypto";
import { A2A_PAIRING_PROOF_KEY_LABEL, A2A_PAIRING_PROOF_TRANSCRIPT_LABEL } from "../../canon/legacy-names.js";
import { normalizeA2aPairingSecret } from "../pairing-code.js";

/**
 * HKDF's `info`: a key from this scheme cannot be read as another's.
 *
 * NO VERSION IN IT, deliberately. The wire version is a field of the
 * transcript, and a version here as well would bind it twice.
 *
 * Stored format: both sides of a pairing derive the key from it, including a
 * peer on an older build, so it keeps the spelling it was first written with
 * for good (operator ruling 45, private-repo/1p/plans/rename-player-one/PLAN.md). So does
 * the transcript label, the first field of every transcript, so a MAC from
 * this scheme is no other's. Both are declared in `canon/legacy-names.ts` and
 * pinned by `canon/held-stored-formats.test.ts`.
 */
export { A2A_PAIRING_PROOF_KEY_LABEL, A2A_PAIRING_PROOF_TRANSCRIPT_LABEL };

/** An Ed25519 public key, raw. */
const IDENTITY_KEY_BYTES = 32;

/** HMAC-SHA256's output. */
const PROOF_BYTES = 32;

export type A2aPairingProofRole = "requester" | "owner";

export type A2aPairingProofTranscript = {
  /**
   * WHICH SIDE IS SPEAKING.
   *
   * Both proofs are over the same facts under the same key, so without this
   * they are the same bytes, and whatever answered the link echoes the asking
   * side's own proof back to it as the owner's. NIST's role string, for NIST's
   * reason.
   */
  role: A2aPairingProofRole;
  /** The pairing wire the exchange ran under. A proof is not portable across wires. */
  wireVersion: number;
  /**
   * The ASKING installation's identity key, raw base64url, AS THIS SIDE SEES IT.
   *
   * The owner takes it from the signature on the request, never from a field a
   * caller could restate. It is what stops a middle re-signing the request
   * under its own key and being granted in the asking side's place: the owner
   * would then verify against a transcript naming the middle's key.
   */
  requesterPublicKey: string;
  /**
   * The OWNING installation's identity key, AS THIS SIDE SEES IT.
   *
   * The asking side takes it from the unsigned reply and pins it; this is what
   * makes that pin mean something. A middle that swaps it makes the two
   * transcripts differ, and the friend's correct secret is refused.
   */
  ownerPublicKey: string;
  /** The OWNER's id for the request: this exchange and no other. */
  requestId: string;
  /**
   * The share token the asking person pasted. HASHED into the transcript, so
   * the link's secret is not copied into one more buffer than it has to be.
   */
  shareToken: string;
  /**
   * The owner's own id for the agent, which arrives in the UNSIGNED reply and
   * which the asking side builds the protocol endpoint from. A reply that names
   * another agent has to break the proof (the key-binding review's D4).
   */
  hostAgentId: string;
  /**
   * Where the asking installation may be called back, or "".
   *
   * `docs/access.md`: the return address is part of what is approved. The
   * owner's person is shown it before they enter anything.
   */
  returnOrigin: string;
};

/** One field, with its length in front. RFC 6189 section 4.4.1.4's rule, kept from `sas.ts`. */
function lengthPrefixed(value: Buffer | string): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([header, bytes]);
}

/**
 * The 32 bytes of an identity key, which is what is bound.
 *
 * The BYTES and not the string: base64url has more than one spelling of the
 * same bytes once padding and stray characters are tolerated, and two honest
 * sides that hashed the strings could disagree for no reason either could see.
 */
function identityKeyBytes(publicKey: string): Buffer {
  const bytes = Buffer.from(publicKey, "base64url");
  if (bytes.length !== IDENTITY_KEY_BYTES) {
    throw new Error("a2a_pairing_proof_bad_public_key");
  }
  return bytes;
}

function wireVersionBytes(wireVersion: number): Buffer {
  if (!Number.isInteger(wireVersion) || wireVersion < 0 || wireVersion > 0xffffffff) {
    throw new Error("a2a_pairing_proof_bad_wire_version");
  }
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(wireVersion, 0);
  return bytes;
}

/** The exact bytes the MAC covers. Exported for the tests that pin each field. */
export function a2aPairingProofTranscriptBytes(transcript: A2aPairingProofTranscript): Buffer {
  return Buffer.concat([
    lengthPrefixed(A2A_PAIRING_PROOF_TRANSCRIPT_LABEL),
    lengthPrefixed(transcript.role),
    lengthPrefixed(wireVersionBytes(transcript.wireVersion)),
    lengthPrefixed(identityKeyBytes(transcript.requesterPublicKey)),
    lengthPrefixed(identityKeyBytes(transcript.ownerPublicKey)),
    lengthPrefixed(transcript.requestId),
    lengthPrefixed(crypto.createHash("sha256").update(transcript.shareToken, "utf8").digest()),
    lengthPrefixed(transcript.hostAgentId),
    lengthPrefixed(transcript.returnOrigin),
  ]);
}

/**
 * The MAC key, from the secret and nothing else.
 *
 * THE SECRET IS NORMALISED HERE, by the one owner of its encoding, and a string
 * that is not a whole secret has no key. That is what makes the length floor a
 * property of this module rather than of its callers: no caller can mint or
 * check a proof under a short secret, because there is no key for one.
 */
function proofKey(secret: string): Buffer | null {
  const normalised = normalizeA2aPairingSecret(secret);
  if (!normalised) {
    return null;
  }
  const ikm = Buffer.from(normalised, "utf8");
  const key = Buffer.from(crypto.hkdfSync("sha256", ikm, Buffer.alloc(0), A2A_PAIRING_PROOF_KEY_LABEL, PROOF_BYTES));
  ikm.fill(0);
  return key;
}

function macOver(key: Buffer, transcript: A2aPairingProofTranscript): Buffer {
  const bytes = a2aPairingProofTranscriptBytes(transcript);
  const mac = crypto.createHmac("sha256", key).update(bytes).digest();
  // As far as JavaScript can reach, and no further: `sas.ts` said the same of
  // its own buffers, and it is still true.
  bytes.fill(0);
  return mac;
}

/**
 * This side's proof that it holds the secret, base64url.
 *
 * Throws on a secret that is not a whole one and on a key that is not a key:
 * both are this instance's own bug or a peer's malformed reply, and a caller
 * that is handed a peer's fields catches and refuses.
 */
export function a2aPairingProof(params: { secret: string; transcript: A2aPairingProofTranscript }): string {
  const key = proofKey(params.secret);
  if (!key) {
    throw new Error("a2a_pairing_proof_bad_secret");
  }
  try {
    return macOver(key, params.transcript).toString("base64url");
  } finally {
    key.fill(0);
  }
}

/**
 * Does this proof show knowledge of this secret, over this transcript?
 *
 * ONE ANSWER, AND ONE COST. A proof that is not a string, not base64url or not
 * 32 bytes, a secret that is not a whole one, a transcript with an unreadable
 * key and a MAC that simply differs are all `false`, and the MAC is computed
 * before the shape of the presented proof is looked at, so a malformed proof
 * costs what a wrong one costs.
 */
export function a2aPairingProofMatches(params: {
  secret: string;
  transcript: A2aPairingProofTranscript;
  proof: unknown;
}): boolean {
  const key = proofKey(params.secret);
  if (!key) {
    return false;
  }
  let expected: Buffer;
  try {
    expected = macOver(key, params.transcript);
  } catch {
    return false;
  } finally {
    key.fill(0);
  }
  const presented = typeof params.proof === "string" ? Buffer.from(params.proof, "base64url") : Buffer.alloc(0);
  // `timingSafeEqual` throws on unequal lengths, so a wrong-length proof is
  // compared against itself and refused by the length.
  const comparable = presented.length === PROOF_BYTES ? presented : expected;
  const equal = crypto.timingSafeEqual(expected, comparable);
  return equal && presented.length === PROOF_BYTES;
}

/** Is this the shape of a proof? For a route that refuses a body before reading a row. */
export function isA2aPairingProofShape(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(value) &&
    Buffer.from(value, "base64url").length === PROOF_BYTES
  );
}
