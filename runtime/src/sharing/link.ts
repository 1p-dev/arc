/**
 * The share link: its secret, the derived token, and reading a pasted link
 * (D1, Q12, security review findings 15, 19 and 22).
 *
 * A token is never stored. It is `base64url(HMAC-SHA256(link secret,
 * "<shareId>:<generation>"))`, 43 characters, and the row keeps only its
 * SHA-256 digest; rotation bumps the generation, so the old token dies with no
 * table of dead tokens. The link secret is 32 random bytes in
 * `state/sharing/link-secret`, mode 0600, minted once by an exclusive create,
 * protected from the agent's file tools and carried by backup with the A2A
 * identity (finding 15, ruling 7).
 *
 * The link is re-derived only where a person or an approved card may read it
 * (`deriveShareLink`), never for a list, an event, a log or model text, and a
 * derived token whose digest is not the row's is never returned: a restored
 * secret that no longer matches answers `link_unavailable`, and the dialog
 * offers Rotate.
 */

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hashA2aOpenServerSecret } from "../a2a/open/server-secret.js";
import { normalizeA2aOrigin } from "../a2a/origin.js";
import { isA2aTwoInstanceTestMode } from "../a2a/two-instance-test-mode.js";
import { playerOneStatePath } from "../canon/paths.js";
import { requireWidening } from "./authority.js";
import type { ShareRecord } from "./store-rows.js";
import { findShareByLinkDigest } from "./store.js";
import { SHARE_JOIN_PATH_PREFIX, type ShareAuthority, type ShareRefusal } from "./types.js";

const SECRET_BYTES = 32;
const SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,256}$/;
const LINK_MAX_CHARS = 2048;

export const SHARE_LINK_SECRET_SEGMENTS = ["sharing", "link-secret"] as const;

export function resolveShareLinkSecretPath(): string {
  return playerOneStatePath(...SHARE_LINK_SECRET_SEGMENTS);
}

function readSecretFile(file: string): Buffer | null {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    return SECRET_SHAPE.test(text) ? Buffer.from(text, "base64url") : null;
  } catch {
    return null;
  }
}

/**
 * The link secret, minted on first use. Two processes racing both end with
 * the winner's secret: the file is written whole to a temporary name and
 * hard-linked into place, which fails if the name exists, so no reader ever
 * sees a half-written secret. Null when the file is unreadable or the state
 * dir is unwritable; callers answer `link_unavailable`.
 */
export function ensureShareLinkSecret(file: string = resolveShareLinkSecretPath()): Buffer | null {
  const held = readSecretFile(file);
  if (held) {
    return held;
  }
  if (fs.existsSync(file)) {
    // A file that is there and unreadable is never replaced: every live link
    // was derived from it, and a person restores it or rotates.
    return null;
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporary, `${randomBytes(SECRET_BYTES).toString("base64url")}\n`, { mode: 0o600, flag: "wx" });
    try {
      fs.linkSync(temporary, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  } catch {
    return null;
  }
  return readSecretFile(file);
}

/** The token for a share at a generation, or null without a secret. */
export function deriveShareToken(
  shareId: string,
  generation: number,
  secret: Buffer | null = ensureShareLinkSecret(),
): string | null {
  if (!secret) {
    return null;
  }
  return createHmac("sha256", secret).update(`${shareId}:${generation}`).digest("base64url");
}

/** The digest a row keeps for a token. */
export function shareLinkDigest(token: string): string | null {
  return hashA2aOpenServerSecret(token);
}

/** The digest of the token a share has at a generation: what create and rotate store. */
export function mintShareLinkDigest(shareId: string, generation: number): string | null {
  const token = deriveShareToken(shareId, generation); // secret-scan-ok: a derived value, not a literal
  return token ? shareLinkDigest(token) : null;
}

export function shareLinkUrl(origin: string, token: string): string {
  return `${origin}${SHARE_JOIN_PATH_PREFIX}${token}`;
}

export function shareAskUrl(origin: string, token: string): string {
  return `${shareLinkUrl(origin, token)}/ask`;
}

/** Whether `http:` addresses and links are accepted: only in the two-instance test mode (finding 22). */
export function shareAllowsPlainHttp(): boolean {
  return isA2aTwoInstanceTestMode();
}

/**
 * The one query parameter a share link may carry: the host agent's id on a
 * chat invite (`?agent=<hostAgentId>`, A34), a routing hint the joiner picks
 * its imported agent by and the owner never reads. Built and read by name.
 */
export const SHARE_LINK_AGENT_PARAM = "agent";

export type ParsedShareLink = { origin: string; token: string; hostAgentId?: string };

/**
 * Read a pasted link: one line, at most 2048 characters, `https:` (`http:`
 * only in the test mode), no credentials and no fragment, the path the join
 * prefix and one token, and at most one query parameter, `agent` (A34).
 */
export function parseShareLink(
  text: unknown,
  options: { allowPlainHttp?: boolean } = {},
): { ok: true; link: ParsedShareLink } | ShareRefusal {
  const refused: ShareRefusal = { ok: false, code: "link_unreadable", message: "That is not a share link." };
  if (typeof text !== "string") {
    return refused;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > LINK_MAX_CHARS || /\s/.test(trimmed)) {
    return refused;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return refused;
  }
  const allowHttp = options.allowPlainHttp ?? shareAllowsPlainHttp();
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    return refused;
  }
  if (url.username || url.password || url.hash) {
    return refused;
  }
  if (!url.pathname.startsWith(SHARE_JOIN_PATH_PREFIX)) {
    return refused;
  }
  const token = url.pathname.slice(SHARE_JOIN_PATH_PREFIX.length); // secret-scan-ok: read from the pasted link, not a literal
  if (!TOKEN_SHAPE.test(token)) {
    return refused;
  }
  const params = [...url.searchParams.entries()];
  if (params.length > 1 || (params.length === 1 && params[0]?.[0] !== SHARE_LINK_AGENT_PARAM)) {
    return refused;
  }
  const origin = normalizeA2aOrigin(url.origin);
  if (!origin) {
    return refused;
  }
  const hostAgentId = params[0]?.[1];
  // An `agent` with no value routes nowhere and is no files link either (fold's hostile table).
  if (params.length === 1 && !hostAgentId) {
    return refused;
  }
  return { ok: true, link: { origin, token, ...(hostAgentId ? { hostAgentId } : {}) } };
}

/** The owner share a presented token names: `files` kind only, by digest (the other kinds have their own routes). */
export function findShareByToken(token: string): ShareRecord | null {
  const digest = shareLinkDigest(token);
  if (!digest) {
    return null;
  }
  const share = findShareByLinkDigest(digest);
  return share && share.kind === "files" && share.role === "owner" ? share : null;
}

/**
 * The share's current link, for a person's connection or an approved card
 * only (Q12). The token is re-derived and must digest to the row's; a mismatch
 * (a secret restored from elsewhere, a corrupt file) is `link_unavailable`.
 */
export function deriveShareLink(
  share: Pick<ShareRecord, "shareId" | "role" | "linkDigest" | "linkGeneration">,
  authority: ShareAuthority,
  origin: string | null,
  /** The kind's address for a token: a public link's is the open route, a chat invite's carries its agent. */
  urlFor: (origin: string, token: string) => string = shareLinkUrl,
): { ok: true; link: string } | ShareRefusal {
  const allowed = requireWidening(authority);
  if (!allowed.ok) {
    return allowed;
  }
  const unavailable: ShareRefusal = {
    ok: false,
    code: "link_unavailable",
    message: "This share's link cannot be shown; rotate it for a new one.",
  };
  if (share.role !== "owner" || !share.linkDigest || !origin) {
    return unavailable;
  }
  const token = deriveShareToken(share.shareId, share.linkGeneration); // secret-scan-ok: a derived value, not a literal
  if (!token || shareLinkDigest(token) !== share.linkDigest) {
    return unavailable;
  }
  return { ok: true, link: urlFor(origin, token) };
}
