import { getPlayerOneDb } from "../player-one-db/database.js";

/**
 * The chats whose first message, as the catalogue stored it, matches a
 * `sessions.list` search (#734).
 *
 * Since #727 that search matches stored fields in SQL and reads no transcript,
 * so a chat was findable by its first message only while its derived title
 * still quoted it: the derived title is the first line cut at 200 characters,
 * and the gateway's auto-title replaces it with a short summary at the end of
 * the first run. The catalogue already keeps the first message's opening lines
 * (`session_index.firstText`, written once per chat by `sessionIndexOnMessage`),
 * so this reads that column and nothing else: one statement, no transcript, no
 * session store.
 *
 * A substring needle cannot use a B-tree index, so the substring form is one
 * scan of the catalogue table with the same escaped, lower-cased LIKE the
 * session store's fields use. A regular expression is tested here, with the
 * same case-insensitive matcher, because the catalogue connection has no
 * REGEXP function; an invalid pattern matches nothing, as it does there.
 *
 * Returns catalogue keys as stored; the caller compares them with its own
 * canonical keys.
 */
export function sessionKeysMatchingFirstText(
  search: string,
  options: { regex?: boolean; transformText?: (text: string) => string } = {},
): string[] {
  const needle = search.trim();
  if (!needle) {
    return [];
  }
  const db = getPlayerOneDb();
  const transform = options.transformText;
  if (options.regex === true) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(needle, "i");
    } catch {
      return [];
    }
    const rows = db
      .prepare("SELECT sessionKey, firstText FROM session_index WHERE firstText IS NOT NULL AND firstText <> ''")
      .all() as Array<{ sessionKey: string; firstText: string }>;
    return rows
      .filter((row) => pattern.test(transform ? transform(row.firstText) : row.firstText))
      .map((row) => row.sessionKey);
  }
  if (transform) {
    const lowerNeedle = needle.toLowerCase();
    const rows = db
      .prepare("SELECT sessionKey, firstText FROM session_index WHERE firstText IS NOT NULL AND firstText <> ''")
      .all() as Array<{ sessionKey: string; firstText: string }>;
    return rows
      .filter((row) => transform(row.firstText).toLowerCase().includes(lowerNeedle))
      .map((row) => row.sessionKey);
  }
  const like = `%${needle.replace(/[\\%_]/g, "\\$&")}%`.toLowerCase();
  const rows = db
    .prepare("SELECT sessionKey FROM session_index WHERE firstText IS NOT NULL AND lower(firstText) LIKE ? ESCAPE '\\'")
    .all(like) as Array<{ sessionKey: string }>;
  return rows.map((row) => row.sessionKey);
}
