// Tracking-link stripping for inbound mail.
//
// ESPs inject open/click tracking links into reply bodies — typically a bracketed
// or angle-wrapped URL on its own line, e.g.
//
//   Auth: dmarc=pass spf=pass dkim=pass
//   [https://<esp-tracking-domain>/tr/op/<long-token>]
//   Thursday works for me, thanks.
//
// They are noise the agent should never see or reason about, and they bloat the
// inbound card. Stripping them HERE — at the channel's agent-facing rendering,
// before the body reaches any flow — fixes it once for every consumer, instead of
// each flow artifact re-implementing a strip (see the engram note
// 2026-05-23-inbound-flow-card-tracking-pixel-leak.md).
//
// CONSERVATIVE BY DESIGN. We only remove the *machine-inserted wrapped* forms:
//   - a line whose entire content is a [url] or <url> (optionally whitespace-padded)
//   - an inline [url] (bracketed; humans don't bracket their own links)
// A BARE url, or one in (parentheses), is LEFT ALONE — a human may have pasted a
// real link they want the operator to see, and we must never eat that. A broad
// "strip every URL" would do exactly that, so we don't.

// Inline bracketed URL: "[https://...]" — the unambiguous machine form.
const INLINE_BRACKETED_URL = /\[\s*https?:\/\/[^\]\s]+\s*\]/gi;
// A whole line that is ONLY a bracketed or angle-wrapped URL, including its line
// break (so removing it doesn't leave a blank line behind).
const STANDALONE_WRAPPED_URL_LINE = /^[ \t]*[[<]\s*https?:\/\/[^\s\]>]+\s*[\]>][ \t]*\r?\n?/gim;

/**
 * Remove ESP tracking links from an inbound body's agent-facing text. Targets only
 * the wrapped forms (see file header); returns the cleaned body, blank lines left
 * behind collapsed and the result trimmed.
 */
export function stripTrackingLinks(raw: string): string {
  if (!raw) return raw;
  let s = raw;
  s = s.replace(STANDALONE_WRAPPED_URL_LINE, "");
  s = s.replace(INLINE_BRACKETED_URL, "");
  s = s.replace(/\n{3,}/g, "\n\n");
  return s.trim();
}
