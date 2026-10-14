// Quote stripping for inbound mail.
//
// Reply bodies in email typically include the full previous thread below an
// "On <date>, <sender> wrote:" marker, with every line prefixed "> ". When
// we feed this to an agent, the quoted history is noise — Player One's own
// inbound history wrapper already presents prior messages. We strip the
// quoted section so the agent sees only the new content from this message.
//
// Strategy:
//   1. Find the first "quote-opener" line — "On ... wrote:", "From: ... Sent:",
//      "-----Original Message-----", or a run of "> "-prefixed lines.
//   2. Drop everything from that line to the end.
//   3. Trim trailing whitespace.
//
// We deliberately preserve the raw body in `bodyText`. `strippedBodyText` is
// what the agent sees; `bodyText` is retained for operator audit, bounce
// classifier lookups, and any future improvement that needs the full thread.

const QUOTE_OPENER_PATTERNS: RegExp[] = [
  // Gmail, Apple Mail, Outlook, most modern clients
  /^On\s.+\s(wrote|said|kirjutas|a écrit|escribió|schrieb):\s*$/i,
  /^On\s.+\sat\s.+\s(wrote|said):\s*$/i,
  // Outlook "From: ... Sent: ..." block
  /^\s*From:\s.+$/im,
  // Traditional Unix-style separator
  /^-{2,}\s*Original Message\s*-{2,}\s*$/i,
  /^_{5,}\s*$/,
];

export type QuoteStripOptions = {
  enabled?: boolean;
  minBodyChars?: number;
};

export function stripQuotedText(raw: string, opts: QuoteStripOptions = {}): string {
  if (opts.enabled === false) return raw;
  if (!raw) return raw;

  const lines = raw.split(/\r?\n/);
  let cutAt = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isQuoteOpener(line)) {
      cutAt = i;
      break;
    }
    // Run of >-prefixed lines — only cut if we're deep enough into the body
    // to avoid cutting a message that legitimately starts with ">".
    if (i > 0 && line.startsWith(">")) {
      // Look ahead: if the NEXT 2+ lines are also quoted, this is the quote block.
      const next1 = lines[i + 1] ?? "";
      const next2 = lines[i + 2] ?? "";
      if (next1.startsWith(">") && next2.startsWith(">")) {
        cutAt = i;
        break;
      }
    }
  }

  const kept = lines.slice(0, cutAt).join("\n").replace(/\s+$/, "");

  // Guard against over-aggressive stripping: if we cut everything, fall back
  // to the original raw body. Better to have noise than an empty message.
  const minChars = opts.minBodyChars ?? 1;
  if (kept.length < minChars) return raw;

  return kept;
}

function isQuoteOpener(line: string): boolean {
  for (const pattern of QUOTE_OPENER_PATTERNS) {
    if (pattern.test(line)) return true;
  }
  return false;
}
