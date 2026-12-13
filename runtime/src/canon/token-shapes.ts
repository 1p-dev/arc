/**
 * Single owner for token-shape redaction specs shared by runtime log redaction
 * (`logging/redact.ts`), secrets-off backup export scans (`backup/token-scan.ts`),
 * and the chat UI secret masker (`ui/src/components/assistant-ui/thread/utils.ts`).
 *
 * Zero imports so both the runtime and the standalone UI build (`Dockerfile.ui`)
 * read the exact same dictionary without drift.
 */

/** Matches only `run_notice` path credentials (`/webhooks/rn_<16+ base64url chars>`). */
export const RUN_NOTICE_URL_PATTERN = String.raw`/webhooks/(rn_[A-Za-z0-9_-]{16,})`;

export type TokenShapeSpec = {
  source: string;
  /**
   * True when the credential's prefix or body has a fixed letter case (e.g. AWS IAM `AKIA`/`ACCA`,
   * Amazon Bedrock `ABSK`, Google `AIza`, and lowercase provider prefixes like `sk-`/`ek_`/`re_`).
   * Compiling these without `/i` prevents case-insensitive false positives on pure lowercase hex
   * digests (`acca...` SHA-256) and base64/base64url digests without weakening real detection.
   */
  caseSensitive?: boolean;
};

/**
 * Patterns that find a credential by its own shape, whatever surrounds it: a
 * bearer token, a PEM block, a known key prefix, a JWT, a Telegram bot token.
 */
export const TOKEN_SHAPE_SPECS: readonly TokenShapeSpec[] = [
  { source: String.raw`\bBearer\s+([A-Za-z0-9._\-+=]{18,})\b` },
  // PEM blocks. ANY label, not only PRIVATE KEY: a block never runs past the
  // next one's BEGIN so unclosed BEGIN runs stay linear.
  { source: String.raw`-----BEGIN [A-Z0-9 ]+-----(?:(?!-----BEGIN )[\s\S])+?-----END [A-Z0-9 ]+-----` },
  // Common token prefixes.
  { source: String.raw`\b(sk-[A-Za-z0-9_-]{8,})\b`, caseSensitive: true },
  // Stripe live secret, organization secret (`sk_org_live_`), and restricted keys.
  { source: String.raw`\b((?:sk(?:_org)?|rk)_live_[A-Za-z0-9]{16,})\b`, caseSensitive: true },
  { source: String.raw`\b(ghp_[A-Za-z0-9]{20,})\b`, caseSensitive: true },
  { source: String.raw`\b(github_pat_[A-Za-z0-9_]{20,})\b`, caseSensitive: true },
  { source: String.raw`\b(xox[baprs]-[A-Za-z0-9-]{10,})\b`, caseSensitive: true },
  { source: String.raw`\b(xapp-[A-Za-z0-9-]{10,})\b`, caseSensitive: true },
  { source: String.raw`\b(xwfp-[A-Za-z0-9-]{10,})\b`, caseSensitive: true },
  { source: String.raw`\b(gsk_[A-Za-z0-9_-]{10,})\b`, caseSensitive: true },
  { source: String.raw`\b(AIza[0-9A-Za-z\-_]{20,})\b`, caseSensitive: true },
  // Google OAuth 2.0 refresh tokens: issued `1//0…` tokens and Google's documented `1//x…` shape.
  { source: String.raw`\b(1//[0x][A-Za-z0-9_-]{20,})`, caseSensitive: true },
  { source: String.raw`\b(pplx-[A-Za-z0-9_-]{10,})\b`, caseSensitive: true },
  { source: String.raw`\b(npm_[A-Za-z0-9]{10,})\b`, caseSensitive: true },
  // AWS access key ids and IAM unique identifiers (including AWPA/AWPO workload identity providers).
  {
    source: String.raw`\b((?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|APKA|AROA|ASCA|AWPA|AWPO)[A-Z0-9]{12,})\b`,
    caseSensitive: true,
  },
  // Amazon Bedrock API keys: uppercase `ABSK` and a base64 body.
  { source: String.raw`\b(ABSK[A-Za-z0-9+/]{32,}={0,2})`, caseSensitive: true },
  // Player One's own prefixes.
  { source: String.raw`\b(ek_[A-Za-z0-9_-]{8,})\b`, caseSensitive: true },
  { source: String.raw`\b(eh_[A-Za-z0-9_-]{8,})\b`, caseSensitive: true },
  { source: String.raw`\b(uat_[A-Za-z0-9_-]{8,})\b`, caseSensitive: true },
  { source: String.raw`\b(crk_[A-Za-z0-9_-]{8,})\b`, caseSensitive: true },
  { source: String.raw`\b(fold_[A-Za-z0-9_-]{8,})\b` },
  // One-use `run_notice` callback URLs (narrow: only `/webhooks/rn_...`, never generic `/webhooks/`).
  { source: RUN_NOTICE_URL_PATTERN },
  // Resend keys.
  { source: String.raw`\b(re_[A-Za-z0-9_-]{16,})\b`, caseSensitive: true },
  // JWT (`eyJ` is the exact-case base64url of `{"`).
  { source: String.raw`\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b`, caseSensitive: true },
  // Telegram Bot API URLs embed the token as `/bot<token>/...` (no word-boundary before digits).
  { source: String.raw`\bbot(\d{6,}:[A-Za-z0-9_-]{20,})\b` },
  { source: String.raw`\b(\d{6,}:[A-Za-z0-9_-]{20,})\b` },
];
