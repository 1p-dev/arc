/**
 * A router's "no account can answer" that quotes an overloaded provider.
 *
 * After a provider overload or 5xx, CLIProxyAPI rests that account and model (60 s unless configured) and answers
 * every call in between itself, with 503 `auth_unavailable` and the reason in its text: "auth_unavailable: no auth
 * available (providers=codex, model=a6/gpt-6.3-astra; last upstream error: server_is_overloaded: ...)". The code alone
 * reads as a spent account, so an overload became a usage cooldown and told the reader their limit was reached.
 *
 * The one rule for it, shared by the router adapters and the general error matchers. Leaf-only: no imports.
 */

const NO_ACCOUNT_RE = /\bauth_unavailable\b|\bno\s+auth\s+available\b/iu;
const QUOTED_ERROR_RE = /\blast[ _]upstream[ _]error\b["']?\s*[:=]\s*/iu;
/** A real limit anywhere in the text wins over an overload word beside it. */
const LIMIT_RE =
  /\b429\b|\b(?:usage|rate|spend|hour(?:ly)?|daily|weekly|monthly|session|concurrency|\d+[ -]?hour)[ _-]?limit|\blimit[ _](?:has[ _]been[ _]|was[ _]|is[ _])?(?:reached|exceeded)|quota|resource[ _](?:has[ _]been[ _])?exhausted|too[ _]many[ _]requests/iu;
/** A refusal of the sign-in, the account or the model: waiting changes nothing, whatever else the text says. */
const REFUSAL_RE =
  /\b40[0-4]\b|not[ _]found|not[ _](?:supported|available|allowed)|does[ _]not[ _](?:support|exist)|unauthori[sz]ed|forbidden|permission[ _]denied|\bexpired\b|\binvalid[ _]|\bcredits?\b|\bbalance\b|\bbilling\b|\bpayment\b|\bsuspended\b|\bdeactivated\b/iu;
const OVERLOAD_RE =
  /overloaded|service[ _](?:is[ _])?(?:temporarily[ _])?unavailable|high[ _]demand|at[ _]capacity|internal[ _]server[ _]error|server[ _]had[ _]an[ _]error|bad[ _]gateway|gateway[ _]time-?out/iu;
/** A 5xx where a status stands: first, or after a word that names one. Never any three digits in the text. */
const SERVER_STATUS_RE =
  /^\W*(?:http\W*)?(?:50[0234]|52\d)\b|\b(?:http|status|code|error)\b\W{0,4}(?:50[0234]|52\d)\b/iu;

/**
 * Anthropic's own word that it has no such model for the account. Another vendor's plain 404 is not one: Google has
 * answered it for a model the account was serving a minute before.
 */
const MODEL_NOT_FOUND_RE = /\bnot_found_error\b[\s\S]{0,40}?\bmodel\b/iu;

/** A quote that opens or closes a JSON string, not one written inside it. */
const BARE_QUOTE_RE = /(?<!\\)"/gu;

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** The text after "last upstream error:", up to the end of the message that holds it. */
function quotedUpstreamError(text: string): string | undefined {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const root = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
      const inner = root.error && typeof root.error === "object" ? (root.error as Record<string, unknown>) : root;
      const field = readString(inner.last_upstream_error) ?? readString(root.last_upstream_error);
      if (field) {
        return field;
      }
      // Decoded, the message ends where it ends: the envelope's own `type` and `code` are not the provider's words.
      const message = readString(inner.message) ?? readString(root.message) ?? readString(root.error);
      const quoted = message ? QUOTED_ERROR_RE.exec(message) : null;
      if (message && quoted) {
        return message.slice(quoted.index + quoted[0].length);
      }
    } catch {
      // Not one JSON envelope (a message already decoded, or cut short): read the text as it stands.
    }
  }
  const quoted = QUOTED_ERROR_RE.exec(text);
  if (!quoted) {
    return undefined;
  }
  const rest = text.slice(quoted.index + quoted[0].length);
  // An envelope cut short: the marker stands inside its message string, which ends at the next bare quote.
  const insideString = (text.slice(0, quoted.index).match(BARE_QUOTE_RE)?.length ?? 0) % 2 === 1;
  const close = insideString ? rest.search(BARE_QUOTE_RE) : -1;
  return close >= 0 ? rest.slice(0, close) : rest;
}

/**
 * True when a router's `auth_unavailable` quotes a provider overload or 5xx as its last upstream error: the account is
 * neither spent nor signed out, and the router tries it again by itself. False without a quoted error, and for one that
 * is a limit or a refusal.
 */
export function isRouterUpstreamOverload(text: string | undefined): boolean {
  if (!text || !NO_ACCOUNT_RE.test(text)) {
    return false;
  }
  const quoted = quotedUpstreamError(text);
  if (!quoted || LIMIT_RE.test(text) || REFUSAL_RE.test(quoted)) {
    return false;
  }
  return OVERLOAD_RE.test(quoted) || SERVER_STATUS_RE.test(quoted);
}

/**
 * True when a router's answer is Anthropic's "no such model" for the account: its 404 passed on, or the
 * `auth_unavailable` the router answers with itself for hours afterwards, quoting that 404.
 */
export function isRouterModelNotFound(status: number | undefined, text: string | undefined): boolean {
  if (!text) {
    return false;
  }
  if (status === 404) {
    return MODEL_NOT_FOUND_RE.test(text);
  }
  const quoted = NO_ACCOUNT_RE.test(text) ? quotedUpstreamError(text) : undefined;
  return quoted !== undefined && MODEL_NOT_FOUND_RE.test(quoted);
}
