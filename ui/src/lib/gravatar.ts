/**
 * Gravatar helpers.
 *
 * The operator has no first-class email: the Player One auth user model stores only
 * username and role, and their display name is on their contact card.
 * The product decision is to treat that name as the Gravatar seed: if the
 * operator happens to use their email as the username (the common case),
 * Gravatar serves their profile picture; if not, the `?d=404` parameter
 * ensures the request returns 404 and the existing initials fallback kicks
 * in via `onError`.
 *
 * Reference (June 2026): https://docs.gravatar.com/rest-api/
 *   - identifier is SHA-256 of the email address, trimmed + lowercased
 *   - `?d=404` returns HTTP 404 when no avatar is associated, which is
 *     the only mode that lets the UI know "fall back to something else"
 *     (the default would otherwise send a generic placeholder PNG)
 *
 * SHA-256 is computed via Web Crypto (built-in browser API, no deps). The
 * function is async because subtle.digest is async; the caller memoises
 * the result so we don't re-hash on every render.
 */

const GRAVATAR_BASE = "https://gravatar.com/avatar";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * True when the input string looks like a syntactically-valid email. Used
 * to short-circuit the Gravatar lookup for usernames that obviously aren't
 * emails (admin, root, frank) — saves a round-trip + a 404 that would
 * otherwise log noise to the JS console.
 */
export function isEmailLike(input: string | undefined | null): boolean {
  if (!input) return false;
  return EMAIL_RE.test(input.trim());
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Build a Gravatar URL for an email-shaped string.
 *
 * Returns null when the input is empty or doesn't look like an email
 * (so a username like "admin" doesn't waste a Gravatar request). The
 * `?d=404` query forces Gravatar to return 404 when there's no avatar
 * for that email, which lets the consumer's `<img onError>` swap to
 * initials instead of showing a generic Gravatar placeholder.
 *
 * Sized at 200px (gravatar `s` param) — the avatar slots we render
 * into are 36-40px so 200 covers the @5x retina case without making
 * the image unnecessarily heavy.
 */
export async function gravatarUrl(emailLike: string | undefined | null): Promise<string | null> {
  if (!isEmailLike(emailLike)) return null;
  const normalized = emailLike!.trim().toLowerCase();
  const hash = await sha256Hex(normalized);
  return `${GRAVATAR_BASE}/${hash}?s=200&d=404`;
}
