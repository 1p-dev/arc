/**
 * `media/inbound`: where the files a person sent over a channel (Telegram,
 * WhatsApp, ...) land in the chat's workspace.
 *
 * A leaf, so the fs bridge of a jail can name the folder without importing the
 * resolver that decides which workspace a chat writes to
 * (`generated-media-destination.ts`, which reads the session index and the
 * projects store). That resolver re-exports it for its existing importers.
 */
export const INBOUND_MEDIA_RELATIVE_DIR = "media/inbound";

/**
 * `attachments`: where the web chat puts a file the operator attaches, as
 * `attachments/<year>/<month>/<day>/<random>/<name>` in the agent's workspace. The
 * browser chooses that path (`ui/src/lib/chat-attachment-store.ts`); the
 * runtime names the folder to keep a jailed agent's chats out of it
 * (`agents/sandbox/chat-uploads.ts`) and out of its Fold index
 * (`knowledge/fold-workspace-excludes.ts`).
 */
export const WEB_CHAT_UPLOADS_DIR = "attachments";

/**
 * A folder that holds one web chat upload: the random one the browser makes
 * under `attachments/`, or the one of the same name that a jailed chat's copy
 * goes to (`jailed-chat-web-uploads.ts`).
 */
const WEB_UPLOAD_OWN_FOLDER =
  /^(?:attachments\/\d{4}\/[a-z]{3}\/\d{2}|media\/inbound\/[0-9a-f]{32}\/operator)\/([0-9a-f]{8})$/;

/**
 * The name of the random folder when `directory` (workspace-relative, posix) is
 * one that holds a single web chat upload, else undefined. It only keeps files
 * of one name apart: a copy keeps it, and a transfer to another instance drops
 * it (`a2a/files/transfer-relative-paths.ts`).
 */
export function webUploadOwnFolder(directory: string): string | undefined {
  return WEB_UPLOAD_OWN_FOLDER.exec(directory)?.[1];
}
