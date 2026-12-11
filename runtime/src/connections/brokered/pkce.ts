import { createHash, randomBytes } from "node:crypto";

const INTENT_ID_PATTERN = /^[A-Za-z0-9_-]{32,128}$/u;
const HANDLE_PATTERN = /^[A-Za-z0-9_-]{16,256}$/u;

export type PkcePair = {
  verifier: string;
  challenge: string;
};

/** Generates an RFC 7636 S256 PKCE pair (43-char base64url verifier and challenge). */
export function generatePkcePair(): PkcePair {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge };
}

export function isValidBrokeredIntentId(value: string): boolean {
  return INTENT_ID_PATTERN.test(value);
}

export function isValidBrokeredHandle(value: string): boolean {
  return HANDLE_PATTERN.test(value);
}
