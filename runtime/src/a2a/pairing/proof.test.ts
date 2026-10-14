import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { recordFailedPairingAttempt } from "../../infra/pairing-attempts.js";
import { A2A_PAIRING_CODE_MAX_ATTEMPTS, formatA2aPairingSecret, generateA2aPairingSecret } from "../pairing-code.js";
import {
  a2aPairingProof,
  a2aPairingProofMatches,
  a2aPairingProofTranscriptBytes,
  isA2aPairingProofShape,
  type A2aPairingProofTranscript,
} from "./proof.js";

/**
 * The proof of knowledge behind pairing wire 4, as pure functions.
 *
 * Every field of the transcript has ONE case here that substitutes it and
 * expects a refusal, named for the attack the field stops. They are the targets
 * of the mutation battery: take a field out of `a2aPairingProofTranscriptBytes`
 * and exactly that case goes green for the attacker, which is red for us.
 */

const key = (): string => crypto.randomBytes(32).toString("base64url");

const REQUESTER_KEY = key();
const OWNER_KEY = key();
const MIDDLE_KEY = key();

function transcript(overrides: Partial<A2aPairingProofTranscript> = {}): A2aPairingProofTranscript {
  return {
    role: "requester",
    wireVersion: 4,
    requesterPublicKey: REQUESTER_KEY,
    ownerPublicKey: OWNER_KEY,
    requestId: "3f0c1b9e-5a44-4d0e-9a53-0f3f1f6f2a10",
    shareToken: "made-up-share-token-for-tests-only-00000000",
    hostAgentId: "researcher",
    returnOrigin: "https://asking.example",
    ...overrides,
  };
}

const SECRET = generateA2aPairingSecret();

describe("a proof of knowledge of the copied secret", () => {
  it("verifies under the same secret and the same transcript, in both directions", () => {
    for (const role of ["requester", "owner"] as const) {
      const proof = a2aPairingProof({ secret: SECRET, transcript: transcript({ role }) });
      expect(isA2aPairingProofShape(proof)).toBe(true);
      expect(a2aPairingProofMatches({ secret: SECRET, transcript: transcript({ role }), proof })).toBe(true);
    }
  });

  it("is HKDF-SHA256 then HMAC-SHA256 over length-prefixed fields in one fixed order", () => {
    // AN INDEPENDENT BUILD OF THE SAME BYTES, so the construction is pinned and
    // not only its self-consistency: two builds that disagree about a label, an
    // order or a prefix pair with nobody, and neither could see why.
    const lp = (value: Buffer | string): Buffer => {
      const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
      const header = Buffer.alloc(4);
      header.writeUInt32BE(bytes.length, 0);
      return Buffer.concat([header, bytes]);
    };
    const t = transcript({ role: "owner" });
    const version = Buffer.alloc(4);
    version.writeUInt32BE(4, 0);
    const bytes = Buffer.concat([
      lp("player-one-a2a-pair-proof-transcript"),
      lp("owner"),
      lp(version),
      lp(Buffer.from(REQUESTER_KEY, "base64url")),
      lp(Buffer.from(OWNER_KEY, "base64url")),
      lp(t.requestId),
      lp(crypto.createHash("sha256").update(t.shareToken, "utf8").digest()),
      lp(t.hostAgentId),
      lp(t.returnOrigin),
    ]);
    expect(a2aPairingProofTranscriptBytes(t).equals(bytes)).toBe(true);
    const k = Buffer.from(
      crypto.hkdfSync("sha256", Buffer.from(SECRET, "utf8"), Buffer.alloc(0), "player-one-a2a-pair-proof-key", 32),
    );
    const expected = crypto.createHmac("sha256", k).update(bytes).digest("base64url");
    expect(a2aPairingProof({ secret: SECRET, transcript: t })).toBe(expected);
  });

  it("is the same proof however the person's copy of the secret was mangled on the way", () => {
    const proof = a2aPairingProof({ secret: SECRET, transcript: transcript() });
    const pasted = ` ${formatA2aPairingSecret(SECRET).toLowerCase().replaceAll("-", " –\n")} `;
    expect(a2aPairingProofMatches({ secret: pasted, transcript: transcript(), proof })).toBe(true);
  });

  it("refuses a wrong secret", () => {
    const proof = a2aPairingProof({ secret: SECRET, transcript: transcript() });
    expect(a2aPairingProofMatches({ secret: generateA2aPairingSecret(), transcript: transcript(), proof })).toBe(false);
  });
});

describe("each field of the transcript, substituted", () => {
  const made = (overrides: Partial<A2aPairingProofTranscript> = {}): string =>
    a2aPairingProof({ secret: SECRET, transcript: transcript(overrides) });
  const accepted = (proof: string, overrides: Partial<A2aPairingProofTranscript> = {}): boolean =>
    a2aPairingProofMatches({ secret: SECRET, transcript: transcript(overrides), proof });

  it("role: whatever answered the link cannot echo our own proof back as the owner's", () => {
    // THE CHEAPEST ATTACK THERE IS. A forged link needs no secret and no key of
    // anybody's for this one: it returns the bytes it was just sent.
    const ours = made({ role: "requester" });
    expect(accepted(ours, { role: "owner" })).toBe(false);
    expect(accepted(made({ role: "owner" }), { role: "requester" })).toBe(false);
  });

  it("requester key: a middle that re-signs our request under its own key is not granted in our place", () => {
    // We proved over OUR key. The owner rebuilds the transcript from the key
    // that signed the request it received, which is the middle's.
    const ours = made({ requesterPublicKey: REQUESTER_KEY });
    expect(accepted(ours, { requesterPublicKey: MIDDLE_KEY })).toBe(false);
  });

  it("owner key: a middle that swaps the key we pin breaks the friend's correct secret", () => {
    // We proved over the key the reply SHOWED us. The real owner rebuilds the
    // transcript with its own, and in the other direction so do we.
    const ours = made({ ownerPublicKey: MIDDLE_KEY });
    expect(accepted(ours, { ownerPublicKey: OWNER_KEY })).toBe(false);
    const theirs = made({ role: "owner", ownerPublicKey: OWNER_KEY });
    expect(accepted(theirs, { role: "owner", ownerPublicKey: MIDDLE_KEY })).toBe(false);
  });

  it("request id: a proof cannot be moved to another exchange", () => {
    const first = made({ role: "owner", requestId: "request-one" });
    expect(accepted(first, { role: "owner", requestId: "request-two" })).toBe(false);
  });

  it("share token: a proof for one publication is not a proof for another", () => {
    const first = made({ shareToken: "token-for-the-researcher" });
    expect(accepted(first, { shareToken: "token-for-the-admin-bot" })).toBe(false);
  });

  it("host agent id: an unsigned reply that names another agent breaks the proof", () => {
    // The key-binding review's D4, measured then: pasted `researcher`, imported
    // `admin-bot`. We prove over the id we were TOLD; the owner over its own.
    const ours = made({ hostAgentId: "admin-bot" });
    expect(accepted(ours, { hostAgentId: "researcher" })).toBe(false);
  });

  it("return origin: the address being approved cannot differ between the two ends", () => {
    const ours = made({ returnOrigin: "https://asking.example" });
    expect(accepted(ours, { returnOrigin: "https://elsewhere.example" })).toBe(false);
    expect(accepted(ours, { returnOrigin: "" })).toBe(false);
  });

  it("wire version: a proof made under one wire is not a proof under another", () => {
    const ours = made({ wireVersion: 4 });
    expect(accepted(ours, { wireVersion: 5 })).toBe(false);
  });

  it("a field cannot eat the boundary of the next one", () => {
    // `ab` + `c` and `a` + `bc` are the same characters in the same order; the
    // length in front of each is what keeps them two transcripts.
    const first = made({ hostAgentId: "ab", returnOrigin: "c" });
    expect(accepted(first, { hostAgentId: "a", returnOrigin: "bc" })).toBe(false);
  });

  it("binds the key's BYTES, so a second spelling of the same key is the same key", () => {
    // 32 bytes leave two unused bits in the last base64url character, so that
    // character has four spellings. Two honest sides must not disagree on it.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = alphabet.indexOf(OWNER_KEY.at(-1) ?? "");
    const respelt = `${OWNER_KEY.slice(0, -1)}${alphabet[last ^ 1]}`;
    expect(respelt).not.toBe(OWNER_KEY);
    expect(Buffer.from(respelt, "base64url").equals(Buffer.from(OWNER_KEY, "base64url"))).toBe(true);
    expect(accepted(made(), { ownerPublicKey: respelt })).toBe(true);
  });
});

describe("what a proof cannot be made from, or made of", () => {
  it("has no key for a short secret: the length floor is this module's, not its callers'", () => {
    // WHY THIS IS THE PIN THAT MATTERS. The asking side's proof reaches
    // whatever answered the link before anything is verified. Under a short
    // secret that proof is an offline oracle for the secret.
    const short = "ABCDE12345";
    expect(() => a2aPairingProof({ secret: short, transcript: transcript() })).toThrow("a2a_pairing_proof_bad_secret");
    // Even a proof some other build DID make under it is refused here.
    const k = Buffer.from(
      crypto.hkdfSync("sha256", Buffer.from(short, "utf8"), Buffer.alloc(0), "player-one-a2a-pair-proof-key", 32),
    );
    const forged = crypto
      .createHmac("sha256", k)
      .update(a2aPairingProofTranscriptBytes(transcript()))
      .digest("base64url");
    expect(a2aPairingProofMatches({ secret: short, transcript: transcript(), proof: forged })).toBe(false);
  });

  it("refuses every malformed proof with the same answer, and never throws", () => {
    const good = a2aPairingProof({ secret: SECRET, transcript: transcript() });
    for (const bad of [undefined, null, 7, {}, "", "AAAA", good.slice(0, -1), `${good}A`, `${good.slice(0, -1)}!`]) {
      expect(a2aPairingProofMatches({ secret: SECRET, transcript: transcript(), proof: bad })).toBe(false);
      expect(isA2aPairingProofShape(bad)).toBe(false);
    }
  });

  it("refuses a transcript whose key is not a key, as a refusal when checking and a throw when minting", () => {
    const bad = transcript({ ownerPublicKey: "not-a-key" });
    expect(() => a2aPairingProof({ secret: SECRET, transcript: bad })).toThrow("a2a_pairing_proof_bad_public_key");
    const good = a2aPairingProof({ secret: SECRET, transcript: transcript() });
    expect(a2aPairingProofMatches({ secret: SECRET, transcript: bad, proof: good })).toBe(false);
  });
});

describe("what a wrong proof costs", () => {
  it("is counted, and the request dies on the fifth", () => {
    // The rule is `recordFailedPairingAttempt`'s and the number is the one the
    // typed code always had. Both ends charge through it: the owner for a wrong
    // secret typed against the asking side's proof, the asking side for an
    // `approved` whose proof does not verify.
    let attempts = 0;
    for (let miss = 1; miss < A2A_PAIRING_CODE_MAX_ATTEMPTS; miss += 1) {
      const outcome = recordFailedPairingAttempt({ attempts, maxAttempts: A2A_PAIRING_CODE_MAX_ATTEMPTS });
      expect(outcome).toEqual({ kind: "count", attempts: miss });
      attempts = miss;
    }
    expect(recordFailedPairingAttempt({ attempts, maxAttempts: A2A_PAIRING_CODE_MAX_ATTEMPTS })).toEqual({
      kind: "burn",
    });
    expect(A2A_PAIRING_CODE_MAX_ATTEMPTS).toBe(5);
  });
});
