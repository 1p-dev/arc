/**
 * The stable visitor id: minted once per browser and Easy instance, sent on
 * every message as `message.metadata["easy.visitor"] = { id }`.
 *
 * The server keys the visitor's contact on it and nothing else: it is a key,
 * never authority (`runtime/src/a2a/open/visitor-declaration.ts`, which reads
 * base64url of 16 to 64 characters). This module imports nothing, so the
 * runtime's own test can import it and prove every id minted here is one the
 * server reads (`runtime/src/a2a/open/visitor-declaration.web-sdk.test.ts`).
 */

/** The key a stable visitor id rides under. */
export const VISITOR_METADATA_KEY = "easy.visitor";

/** 128 random bits, base64url, no padding: 22 characters. */
export function mintVisitorId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** What this client accepts back from storage: exactly what it mints. */
export const VISITOR_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
