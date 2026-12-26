import type { DatabaseSync } from "node:sqlite";

/**
 * "This column contains this text, whatever the case", for the catalogue's
 * title and message-preview searches.
 *
 * SQLite's `LIKE` folds the letters A to Z and nothing else, so a search for
 * "żurrieq" missed a chat titled "Żurrieq". A needle with no letter outside
 * ASCII keeps the plain `LIKE`, which is all it needs and costs what it always
 * did. A needle with one gets two terms joined by AND. The first is a `LIKE`
 * that lets any character stand in for such a letter, so SQLite still reads
 * the column at its own speed and passes on only the few rows that could match.
 * The second is the exact test, on the lower case of the column
 * (`fold_case`, a function this connection is given once), and it runs on
 * those rows alone. No column is added and no index changes.
 */

const FOLD_CASE_FUNCTION = "fold_case";

const connectionsWithFold = new WeakSet<DatabaseSync>();

const ASCII_ONLY = /^\p{ASCII}*$/u;

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, "\\$&");
}

/** A letter that has another case, outside ASCII: the ones `LIKE` cannot fold. */
function hasOtherCase(char: string): boolean {
  return char.toLowerCase() !== char.toUpperCase();
}

/** The needle as a `LIKE` pattern in which a letter `LIKE` cannot fold matches any one character. */
function looseLikePattern(needle: string): string {
  let pattern = "";
  for (const char of needle) {
    pattern += char.charCodeAt(0) > 0x7f && hasOtherCase(char) ? "_" : escapeLike(char);
  }
  return `%${pattern}%`;
}

function ensureFoldCase(db: DatabaseSync): void {
  if (connectionsWithFold.has(db)) {
    return;
  }
  db.function(FOLD_CASE_FUNCTION, { deterministic: true }, (text: unknown) =>
    typeof text === "string" ? text.toLowerCase() : null,
  );
  connectionsWithFold.add(db);
}

/**
 * The SQL for "`column` contains `needle`, ignoring case" and the values it
 * binds, in order. `column` is a column name written in this module's callers,
 * never user text.
 */
export function containsIgnoringCase(
  db: DatabaseSync,
  column: string,
  needle: string,
): { sql: string; values: string[] } {
  if (ASCII_ONLY.test(needle)) {
    return { sql: `${column} LIKE ? ESCAPE '\\'`, values: [`%${escapeLike(needle)}%`] };
  }
  ensureFoldCase(db);
  return {
    sql: `(${column} LIKE ? ESCAPE '\\' AND ${FOLD_CASE_FUNCTION}(${column}) LIKE ? ESCAPE '\\')`,
    values: [looseLikePattern(needle), `%${escapeLike(needle.toLowerCase())}%`],
  };
}
