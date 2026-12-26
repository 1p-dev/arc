/**
 * A refused start says "Nothing was started." The same reason is also shown where nobody started anything (the Run on
 * menus, the Coders page), and there that sentence is left out, wherever in the reason it stands. Only as a sentence of
 * its own: "nothing was started fresh" says something else.
 */
export function withoutNothingWasStarted(reason: string): string {
  return reason.replace(/\s*\bNothing was started\.(?=\s|$)/gu, "").trim();
}
