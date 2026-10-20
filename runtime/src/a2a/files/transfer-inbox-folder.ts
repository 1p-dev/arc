/**
 * The one folder received file sets live under, in whichever workspace the
 * destination rule picks (`transfer-destination.ts`, which re-exports it).
 *
 * A leaf, so a jail's fs bridge can name the folder (`agents/sandbox/
 * chat-uploads.ts` hides other chats' sets under it) without importing the
 * rule's own dependencies: the session index, the projects store, the
 * workspaces manager.
 */
export const A2A_TRANSFER_INBOX_FOLDER = "inbox";
