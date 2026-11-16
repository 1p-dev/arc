/**
 * A read-only copy's link: `<public address>/__a2a__/read/<token>`.
 *
 * The token is the share links' own derivation (`sharing/link.ts`): an
 * HMAC-SHA256 of the instance's link secret, 256 bits, never stored; the row
 * keeps only its digest, and New link moves the generation so the old token
 * dies. The input is domain-separated (`readonly:<id>`), and copies keep their
 * digests in their own table, so a copy's token is never a share link and a
 * share link never opens a copy.
 */

import { deriveShareToken, shareLinkDigest } from "../link.js";
import { READONLY_ROUTE_PREFIX, READONLY_TOKEN_DOMAIN } from "./types.js";

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function readonlyToken(localId: string, generation: number, secret?: Buffer | null): string | null {
  return secret === undefined
    ? deriveShareToken(`${READONLY_TOKEN_DOMAIN}${localId}`, generation)
    : deriveShareToken(`${READONLY_TOKEN_DOMAIN}${localId}`, generation, secret);
}

/** The digest the row keeps for a copy at a generation, or null without a link secret. */
export function mintReadonlyDigest(localId: string, generation: number): string | null {
  const token = readonlyToken(localId, generation); // secret-scan-ok: a derived value, not a literal
  return token ? shareLinkDigest(token) : null;
}

export function readonlyUrl(origin: string, token: string): string {
  return `${origin}${READONLY_ROUTE_PREFIX}/${token}`;
}

/** The copy's current link, re-derived and checked against the row's digest; null when it cannot be shown. */
export function deriveReadonlyLink(
  copy: { localId: string; linkGeneration: number; linkDigest: string | null },
  origin: string | null,
): string | null {
  if (!origin || !copy.linkDigest) {
    return null;
  }
  const token = readonlyToken(copy.localId, copy.linkGeneration); // secret-scan-ok: a derived value, not a literal
  return token && shareLinkDigest(token) === copy.linkDigest ? readonlyUrl(origin, token) : null;
}

/** A file's address in a copy (`file-id.ts`), or the place an older snapshot's file has. */
const FILE_ADDRESS_SHAPE = /^[A-Za-z0-9_-]{1,22}$/;

/**
 * What a request on the route asks for: the page, one file's bytes (`/f/`,
 * its download), one file's preview (`/p/`), a PDF for the browser's viewer
 * (`/v/`, `pdf.ts`), or a signed-in reader's way in. A file is named by its
 * address, never by its place in the snapshot.
 */
export type ReadonlyRequest =
  | { token: string; kind: "page" }
  | { token: string; kind: "file"; address: string }
  | { token: string; kind: "preview"; address: string }
  | { token: string; kind: "view"; address: string }
  | { token: string; kind: "signin" };

const FILE_KINDS = { f: "file", p: "preview", v: "view" } as const;

/** A request path on the route, or null for anything else. */
export function parseReadonlyPath(rawUrl: string | undefined): ReadonlyRequest | null {
  const path = (rawUrl ?? "").split("?")[0] ?? "";
  // path-comparison-allow: a URL route prefix on a request path, not a filesystem path
  if (!path.startsWith(`${READONLY_ROUTE_PREFIX}/`)) {
    return null;
  }
  const segments = path.slice(READONLY_ROUTE_PREFIX.length + 1).split("/");
  const [token, kind, address, ...rest] = segments;
  if (!token || !TOKEN_SHAPE.test(token) || rest.length > 0) {
    return null;
  }
  if (kind === undefined || (kind === "" && address === undefined)) {
    return { token, kind: "page" };
  }
  if (kind === "signin" && address === undefined) {
    return { token, kind: "signin" };
  }
  if ((kind === "f" || kind === "p" || kind === "v") && address !== undefined && FILE_ADDRESS_SHAPE.test(address)) {
    return { token, kind: FILE_KINDS[kind], address };
  }
  return null;
}

/** The one query parameter the signin path reads: its one-time code. */
export function readonlySigninCode(rawUrl: string | undefined): string | null {
  const query = (rawUrl ?? "").split("?")[1] ?? "";
  const code = new URLSearchParams(query).get("code");
  return code && /^[A-Za-z0-9_-]{43}$/.test(code) ? code : null;
}
