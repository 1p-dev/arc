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
 * `attachments/<year>/<month>/<day>/<name>` in the agent's workspace. The
 * browser chooses that path (`ui/src/lib/chat-attachment-store.ts`); the
 * runtime names the folder to keep a jailed agent's chats out of it
 * (`agents/sandbox/chat-uploads.ts`) and out of its Fold index
 * (`knowledge/fold-workspace-excludes.ts`).
 */
export const WEB_CHAT_UPLOADS_DIR = "attachments";
