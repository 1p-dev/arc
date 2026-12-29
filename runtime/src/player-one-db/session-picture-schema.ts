import type { DatabaseSync } from "node:sqlite";

/**
 * A chat's own picture in the chat list: an icon's name or an image's file
 * name, as a project keeps its own. Both are null for a chat that wears its
 * letters, which every chat does until somebody picks something.
 *
 * The index holds the few chats with an image, so the route that serves one can
 * ask whether any chat still uses it without reading the catalogue.
 */
export function ensureSessionPictureColumns(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(session_index)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "avatarKind")) {
    db.exec("ALTER TABLE session_index ADD COLUMN avatarKind TEXT");
  }
  if (!columns.some((column) => column.name === "avatarValue")) {
    db.exec("ALTER TABLE session_index ADD COLUMN avatarValue TEXT");
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_session_index_avatar_image
             ON session_index(avatarValue) WHERE avatarKind = 'image'`);
}
