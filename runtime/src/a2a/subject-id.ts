/**
 * Who is speaking, as an id the other instance can keep but cannot read.
 *
 * The other side of a connection keeps a contact for everybody who talks to
 * it (`conversation/speaker-contact.ts`), so it needs a key for each speaker
 * that stays the same across messages and conversations. A display name is not
 * one: two people called Betsy look the same, and a rename would split one
 * person into two. The local agent id or the operator would be one, but they
 * are this instance's own names and nothing the other side needs to learn.
 *
 * So the sender sends a keyed digest: HMAC-SHA256 over the local id, under a
 * key only this instance holds. It is stable, it is opaque, and it cannot be
 * turned back into the id or guessed from a list of likely ids, which is what
 * a bare hash of a guessable agent id would allow.
 *
 * THE KEY IS DERIVED FROM THE INSTANCE'S IDENTITY KEY, not kept in a file of
 * its own. HKDF with a label of its own, so the digest reveals nothing about
 * the signing key and the signing key signs nothing with it. Deriving it means
 * no second secret to create, back up, or find damaged, and its lifetime is
 * exactly the identity's: a rotated identity is a new key id on the other
 * side, which already makes every address there new (a peer is its key), so a
 * digest that changed with it loses nothing that was not already lost.
 *
 * NEVER CREATES AN IDENTITY. An instance with no identity file sends no
 * subject id and the other side keys the speaker by name, exactly as it does
 * for an older peer. Creating one here would make a display fact mint the
 * instance's credential, and would do it from a test that forgot to isolate
 * its state directory.
 */

import { createHmac, createPrivateKey, hkdfSync } from "node:crypto";
import fs from "node:fs";
import { loadA2aInstanceIdentity, resolveA2aIdentityPath } from "./identity.js";

/** Who on this instance is speaking. */
export type A2aLocalSubject =
  /** One of this instance's agents, by its local id. */
  | { kind: "agent"; agentId: string }
  /** The person operating this instance. One per instance today. */
  | { kind: "human" };

const SUBJECT_KEY_SALT = "easy.a2a.subject";
const SUBJECT_KEY_INFO = "v1";

let cached: { privateKeyPem: string; key: Buffer } | null = null;

function subjectKey(): Buffer | null {
  if (!fs.existsSync(resolveA2aIdentityPath())) {
    return null;
  }
  const loaded = loadA2aInstanceIdentity();
  if (!loaded.ok) {
    return null;
  }
  const { privateKeyPem } = loaded.identity;
  if (cached?.privateKeyPem !== privateKeyPem) {
    const ikm = createPrivateKey(privateKeyPem).export({ format: "der", type: "pkcs8" });
    cached = {
      privateKeyPem,
      key: Buffer.from(hkdfSync("sha256", ikm, SUBJECT_KEY_SALT, SUBJECT_KEY_INFO, 32)),
    };
  }
  return cached.key;
}

function subjectInput(subject: A2aLocalSubject): string {
  // Namespaced by kind, so an agent whose id happened to be "operator" and the
  // operator can never share a digest.
  return subject.kind === "agent" ? `agent:${subject.agentId}` : "human:operator";
}

/**
 * The opaque id the other side keys this speaker by, or undefined when this
 * instance has no usable identity to key it with.
 *
 * base64url of a SHA-256 HMAC: 43 characters, inside the bounds the reader
 * holds a peer to (`wire/envelope.ts` `readA2aWireSubjectId`).
 */
export function deriveA2aSubjectId(subject: A2aLocalSubject): string | undefined {
  if (subject.kind === "agent" && !subject.agentId.trim()) {
    return undefined;
  }
  try {
    const key = subjectKey();
    return key ? createHmac("sha256", key).update(subjectInput(subject)).digest("base64url") : undefined;
  } catch {
    // A display fact: a key that cannot be derived costs the other side a
    // stable key for this speaker, never the message.
    return undefined;
  }
}
