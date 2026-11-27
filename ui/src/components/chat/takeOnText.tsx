import type { ReactNode } from "react";

/**
 * A take-on card's text (A-1127-14), drawn the same on the chat's card (`ExecApprovalCard.tsx`) and in the operator
 * inbox (`OperatorInbox.tsx`): proportional text, the runtime's own line per part, outside content's escapes muted.
 */

/** The box's type for a take-on card's text, in place of a command's monospace. */
export const TAKE_ON_TEXT_CLASS = "text-xs leading-relaxed text-foreground/85";

/**
 * The escapes the runtime writes into a take-on card's text for what outside
 * content carried: a line break as `\n`, a tab as `\t`, a backslash as `\\`,
 * any other invisible character as `\u{XXXX}`. Real line breaks are the
 * text's own structure and stay breaks.
 */
export const TAKE_ON_ESCAPE = /\\(?:n|t|\\|u\{[0-9A-F]{1,6}\})/g;

/** A take-on card's text with each escape drawn muted, the rest as it is. */
export function withMutedEscapes(command: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of command.matchAll(TAKE_ON_ESCAPE)) {
    const at = match.index ?? 0;
    if (at > last) parts.push(command.slice(last, at));
    parts.push(
      <span key={at} data-exec-approval-escape className="text-muted-foreground">
        {match[0]}
      </span>,
    );
    last = at + match[0].length;
  }
  if (last < command.length) parts.push(command.slice(last));
  return parts;
}
