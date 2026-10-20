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
