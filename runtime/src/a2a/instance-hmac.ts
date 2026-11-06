/**
 * A keyed digest only this instance can compute, for ids it keeps but must not read back.
 *
 * Three callers, one mechanism. A speaker's subject id (`subject-id.ts`): the
 * other side keys our agents and our operator by it. A public-link visitor's
 * declared id (`open/visitor-declaration.ts`): this side keys a returning
 * visitor's contact by it. A jailed chat's upload folder
 * (`agents/sandbox/chat-uploads.ts`): named from a session key that can carry a
 * phone number. All want the same three properties: stable, opaque, and not
 * guessable from a list of likely inputs, which a bare hash of a guessable id
 * would be.
 *
 * THE KEY IS DERIVED FROM THE INSTANCE'S IDENTITY KEY, not kept in a file of
 * its own. HKDF, with a salt per purpose, so no digest reveals anything about
 * the signing key, the signing key signs nothing with it, and the two purposes
 * never share a key. Deriving it means no second secret to create, back up, or
 * find damaged, and its lifetime is exactly the identity's.
 *
 * NEVER CREATES AN IDENTITY. An instance with no identity file gets undefined
 * and its caller degrades. Creating one here would make a display fact mint the
 * instance's credential, and would do it from a test that forgot to isolate
 * its state directory.
 */

import { createHmac, createPrivateKey, hkdfSync } from "node:crypto";
import fs from "node:fs";
import { A2A_OPEN_VISITOR_HMAC_PURPOSE, A2A_SUBJECT_HMAC_PURPOSE } from "../canon/legacy-names.js";
import { loadA2aInstanceIdentity, resolveA2aIdentityPath } from "./identity.js";

/**
 * Stored formats: the HKDF salts of a speaker's subject id (`subject-id.ts`)
 * and of a public-link visitor's declared id (`open/visitor-declaration.ts`).
 * Peers key our agents and our operator by the one digest, and returning
 * visitors' contacts are filed under the other, so both keep the spelling
 * they were first written with for good (operator ruling 45,
 * private-repo/1p/plans/rename-player-one/PLAN.md). Declared in `canon/legacy-names.ts`;
 * pinned by `canon/held-stored-formats.test.ts`.
 */
export { A2A_OPEN_VISITOR_HMAC_PURPOSE, A2A_SUBJECT_HMAC_PURPOSE };

/**
 * The HKDF salt of a jailed chat's upload folder name. A stored format from the
 * day it shipped: the folder names on disk are digests under it, so a new
 * spelling would move every chat away from its files.
 */
export const SANDBOX_CHAT_UPLOAD_HMAC_PURPOSE = "player-one.sandbox.chat-upload-folder";

/** What a digest is for. Each purpose is its own HKDF salt, so its own key. */
export type A2aInstanceHmacPurpose =
  | typeof A2A_SUBJECT_HMAC_PURPOSE
  | typeof A2A_OPEN_VISITOR_HMAC_PURPOSE
  | typeof SANDBOX_CHAT_UPLOAD_HMAC_PURPOSE;

const KEY_INFO = "v1";

let cached: { privateKeyPem: string; keys: Map<A2aInstanceHmacPurpose, Buffer> } | null = null;

function instanceKey(purpose: A2aInstanceHmacPurpose): Buffer | null {
  if (!fs.existsSync(resolveA2aIdentityPath())) {
    return null;
  }
  const loaded = loadA2aInstanceIdentity();
  if (!loaded.ok) {
    return null;
  }
  const { privateKeyPem } = loaded.identity;
  if (cached?.privateKeyPem !== privateKeyPem) {
    cached = { privateKeyPem, keys: new Map() };
  }
  let key = cached.keys.get(purpose);
  if (!key) {
    const ikm = createPrivateKey(privateKeyPem).export({ format: "der", type: "pkcs8" });
    key = Buffer.from(hkdfSync("sha256", ikm, purpose, KEY_INFO, 32));
    cached.keys.set(purpose, key);
  }
  return key;
}

/**
 * base64url of an HMAC-SHA256 over `input` under this instance's key for
 * `purpose` (43 characters), or undefined when there is no usable identity to
 * key it with. Never throws: a key that cannot be derived is the caller's
 * degrade, never its failure.
 */
export function a2aInstanceHmac(purpose: A2aInstanceHmacPurpose, input: string): string | undefined {
  return a2aInstanceHmacer(purpose)?.(input);
}

/**
 * `a2aInstanceHmac` for many inputs: the identity file is read once, here,
 * rather than once per digest. Undefined when there is no usable identity.
 * For a caller that names every chat an agent has (`chat-upload-eviction.ts`).
 */
export function a2aInstanceHmacer(purpose: A2aInstanceHmacPurpose): ((input: string) => string) | undefined {
  let key: Buffer | null;
  try {
    key = instanceKey(purpose);
  } catch {
    return undefined;
  }
  return key ? (input) => createHmac("sha256", key).update(input).digest("base64url") : undefined;
}
