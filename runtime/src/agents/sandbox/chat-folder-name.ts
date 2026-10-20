import { a2aInstanceHmacer, SANDBOX_CHAT_UPLOAD_HMAC_PURPOSE } from "../../a2a/instance-hmac.js";

/**
 * The name of a jailed chat's own folder: where its uploads go
 * (`media/inbound/<folder>/`) and where file sets a paired instance sends it go
 * (`inbox/<folder>/<set>/`). See `./chat-uploads.ts` for why there is one.
 *
 * 32 hex characters of an HMAC of the chat's session key under a key only this
 * instance holds (`a2aInstanceHmac`, derived from the instance identity):
 * never the key itself, which can carry a phone number, and not a bare hash of
 * it either, which a list of phone numbers would reverse (A4 review, note 3).
 * Stable for the chat's life, so a retried turn and a later message find the
 * same folder; it changes only if the operator rotates the instance identity,
 * after which each chat starts a new folder and the old ones stay on disk,
 * hidden.
 *
 * NO KEY, NO FOLDER. An instance whose identity file is missing or damaged
 * cannot name a folder. Its jailed chats then stage nothing (a received file
 * keeps its media-store path, as one over the quota does) and every chat folder
 * is hidden from every run: the failure closes.
 *
 * A leaf, so the quota (`./chat-upload-quota.ts`) can tell a chat's folder from
 * anything else in the same place without importing the rules that use it.
 */

const CHAT_FOLDER_NAME = /^[0-9a-f]{32}$/;

/**
 * The subfolder of a chat's upload folder that holds the operator's own
 * copies: what the operator attached in the web chat
 * (`sessions/jailed-chat-web-uploads.ts`) and the long transcripts of their
 * voice notes (`media-understanding/workspace-attachment-preprocessor.ts`),
 * `media/inbound/<chat>/operator/`. The operator's chat history names these
 * files, so they are never evicted and never count toward the agent's quota
 * (`chat-upload-quota.ts`, `chat-upload-eviction.ts`); they go only when the
 * chat itself is deleted. Nothing a visitor sends can land here: a channel
 * upload is placed by its own name directly in the chat's folder, and a
 * name never holds a `/`.
 */
export const CHAT_OPERATOR_COPIES_FOLDER = "operator";

/**
 * The name of one chat's own folder, or undefined when this instance has no
 * identity to key it with. Reads the identity file: callers name a chat's
 * folder once, never per path.
 */
export function chatUploadFolderName(sessionKey: string): string | undefined {
  return chatUploadFolderNamer()?.(sessionKey);
}

/**
 * `chatUploadFolderName` for many chats: the identity file is read once, when
 * this is called. Undefined when this instance has no identity to key with.
 */
export function chatUploadFolderNamer(): ((sessionKey: string) => string) | undefined {
  const hmac = a2aInstanceHmacer(SANDBOX_CHAT_UPLOAD_HMAC_PURPOSE);
  return hmac
    ? (sessionKey) => Buffer.from(hmac(sessionKey.trim().toLowerCase()), "base64url").toString("hex").slice(0, 32)
    : undefined;
}

/**
 * Has this directory name the shape of a chat's folder? What else sits beside
 * the chats' folders (the flat files the shared upload folder held, the sets
 * the shared inbox held under 8-hex names) does not.
 */
export function isChatFolderName(name: string): boolean {
  return CHAT_FOLDER_NAME.test(name);
}
