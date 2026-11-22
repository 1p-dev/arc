/**
 * The whole new text of a shared instruction file, as an `instructions-edit`
 * card shows it (security review of lane H item 6, M1): what the operator
 * approves is what is written, so a character that would not show is drawn as
 * its code point in a red chip instead of being passed through invisibly. The
 * runtime refuses such text before a card is raised (runtime
 * `instructions/visible-text.ts`, the same character classes); this is the
 * card's own guard for any text that reaches it anyway.
 */

import type { ReactNode } from "react";

/** Control characters other than a tab and a new line, format characters, separators, and variation selectors but an emoji's own. */
const HIDDEN = /(?!\t|\n|\uFE0F)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Variation_Selector}\u{E0000}-\u{E007F}]/gu;

function codePointOf(character: string): string {
  return `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
}

export function InstructionsEditText({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(HIDDEN)) {
    const at = match.index ?? 0;
    if (at > last) {
      parts.push(text.slice(last, at));
    }
    const code = codePointOf(match[0]);
    parts.push(
      <span
        key={`${at}-${code}`}
        data-permission-request-hidden-character={code}
        title="A character that does not show when the file is read"
        className="mx-px rounded bg-destructive/15 px-0.5 text-destructive"
      >
        {`⟨${code}⟩`}
      </span>,
    );
    last = at + match[0].length;
  }
  if (last < text.length) {
    parts.push(text.slice(last));
  }
  return <>{parts}</>;
}
