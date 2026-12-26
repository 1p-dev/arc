/**
 * An outside sender's words as the model reads them. The runtime writes its own headers and sender labels as bracketed
 * lines; the same line in somebody else's words is theirs, so its brackets become round ones. A pure function of the
 * text, applied to the model's copy alone: the stored message and the chat show what was sent.
 *
 * It covers the forms the runtime writes. The label in front of the words, which comes from the sender's record, is
 * what says whose they are.
 */

import { sanitizeInboundSystemTags } from "../auto-reply/reply/inbound-text.js";
import { isHarnessSessionPeerId, type TeamChatRemoteAuthor } from "../sessions/remote-author.js";

const GAP = "[\\s\\p{Cf}]*";
const QUOTED = '"(?:\\\\.|[^"\\\\[\\r\\n])*"';

/** How each bracketed line the runtime writes begins, after its bracket. */
const OWN_OPENINGS = [
  "mid-turn\\b",
  "(?:system\\s*message|system|assistant|internal)" + GAP + "\\]",
  "team\\s+chat\\b",
  "trusted\\s+contact\\b",
  "from\\s+your\\s+(?:manager|paired\\s+teammate)\\b",
  "owner,\\s*private\\b",
  "remote(?:" + GAP + "\\]|\\s+(?:agent|person|message)\\b)",
  // A name the runtime writes as JSON, such as a channel sender's, has its quotes escaped.
  '(?:agent|person)\\s+\\\\?"',
  "an\\s+app\\s+via\\s+the\\s+API\\b",
  "(?:an\\s+Arc\\s+app|a\\s+software\\s+caller),\\s*not\\s+the\\s+operator\\b",
  'flow\\s+\\\\?"',
  "connected\\s+instance:",
  "you\\s*→",
  "thread=",
].join("|");

// Both stop at the next bracket, so a long text costs one pass.
const OWN_TAG = new RegExp(`\\[(${GAP}(?=${OWN_OPENINGS})(?:${QUOTED}|[^[\\]"\\r\\n])*)\\]`, "giu");
const OWN_OPENING = new RegExp(`\\[(?=${GAP}(?:${OWN_OPENINGS}))`, "giu");
const OWN_PLAIN_LINE = new RegExp(
  `^(${GAP})(Team-chat\\s+metadata|This\\s+message\\s+is\\s+from\\s+your\\s+(?:teammate|manager))(?=\\W)`,
  "gimu",
);

export function neutralizeOutsideText(text: string): string {
  return sanitizeInboundSystemTags(text)
    .replace(OWN_TAG, "($1)")
    .replace(OWN_OPENING, "(")
    .replace(OWN_PLAIN_LINE, "$1(untrusted) $2");
}

/**
 * Whether a remote author's words are an outside sender's. Not this installation's own: a notice it composed, or the
 * report of a coding harness session it started.
 */
export function isOutsideAuthor(author: TeamChatRemoteAuthor | undefined): boolean {
  return author?.kind !== "notice" && !isHarnessSessionPeerId(author?.peerId);
}
