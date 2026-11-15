/**
 * "Only people signed in to this instance": how a copy in that mode lets a
 * signed-in person read it (Frank, 2026-11-15).
 *
 * The web UI holds its sign-in in the browser's storage, not in a cookie, so
 * a plain link cannot carry it. A signed-in page at `/read/<token>` (the UI's,
 * behind its own sign-in) asks `shares.readonly.signin` for a one-time code on
 * the person's own connection, and sends the browser to
 * `/__a2a__/read/<token>/signin?code=<code>`. The route spends the code and
 * sets a cookie for that copy's path alone, then shows the page; every later
 * page, preview and file of that copy reads the cookie.
 *
 * KEPT APART FROM THE ANYONE MODE: the route reads this cookie only for a copy
 * in this mode, after its token has resolved, so an anyone-link never reads a
 * cookie at all. A session belongs to one copy at one link generation: a New
 * link, an End, or a change of mode ends it. Codes and sessions live in this
 * process only (a restart signs the reader in again through the UI, unseen),
 * and only their SHA-256 digests are kept.
 */

import { createHash, randomBytes } from "node:crypto";
import { READONLY_ROUTE_PREFIX } from "./types.js";

/** The cookie a signed-in reader carries for one copy's path. */
export const READONLY_SESSION_COOKIE = "p1_read";
const CODE_TTL_MS = 2 * 60_000;
const SESSION_TTL_MS = 12 * 60 * 60_000;
const MAX_CODES = 1_000;
const MAX_SESSIONS = 5_000;
const VALUE_SHAPE = /^[A-Za-z0-9_-]{43}$/;

type Grant = { localId: string; generation: number; expiresAt: number };

const codes = new Map<string, Grant>();
const sessions = new Map<string, Grant>();

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function remember(map: Map<string, Grant>, max: number, value: string, grant: Grant): void {
  map.set(digest(value), grant);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

function prune(map: Map<string, Grant>, now: number): void {
  for (const [key, grant] of map) {
    if (grant.expiresAt <= now) {
      map.delete(key);
    }
  }
}

/** A one-time code for a signed-in person to open one copy, good for two minutes. */
export function mintReadonlySigninCode(copy: { localId: string; linkGeneration: number }, now: number): string {
  prune(codes, now);
  const code = randomBytes(32).toString("base64url");
  remember(codes, MAX_CODES, code, {
    localId: copy.localId,
    generation: copy.linkGeneration,
    expiresAt: now + CODE_TTL_MS,
  });
  return code;
}

/**
 * Spend a code for this copy: a session value when it was minted for this copy
 * at this generation and has not run out, else null. A code is spent whatever
 * the outcome.
 */
export function redeemReadonlySigninCode(
  code: string,
  copy: { localId: string; linkGeneration: number },
  now: number,
): string | null {
  if (!VALUE_SHAPE.test(code)) {
    return null;
  }
  const key = digest(code);
  const grant = codes.get(key);
  codes.delete(key);
  if (!grant || grant.localId !== copy.localId || grant.generation !== copy.linkGeneration || grant.expiresAt <= now) {
    return null;
  }
  prune(sessions, now);
  const session = randomBytes(32).toString("base64url");
  remember(sessions, MAX_SESSIONS, session, {
    localId: copy.localId,
    generation: copy.linkGeneration,
    expiresAt: now + SESSION_TTL_MS,
  });
  return session;
}

/** The session values a Cookie header carries under this cookie's name, in order. */
function cookieValues(header: string | string[] | undefined): string[] {
  const text = Array.isArray(header) ? header.join("; ") : (header ?? "");
  return text
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${READONLY_SESSION_COOKIE}=`))
    .map((part) => part.slice(READONLY_SESSION_COOKIE.length + 1));
}

/** Whether the request carries a live session for this copy at its current generation. */
export function hasReadonlySession(
  cookieHeader: string | string[] | undefined,
  copy: { localId: string; linkGeneration: number },
  now: number,
): boolean {
  return cookieValues(cookieHeader).some((value) => {
    if (!VALUE_SHAPE.test(value)) {
      return false;
    }
    const grant = sessions.get(digest(value));
    return Boolean(
      grant && grant.localId === copy.localId && grant.generation === copy.linkGeneration && grant.expiresAt > now,
    );
  });
}

/** End every code and session of a copy: its mode changed, or it ended. */
export function forgetReadonlySessions(localId: string): void {
  for (const map of [codes, sessions]) {
    for (const [key, grant] of map) {
      if (grant.localId === localId) {
        map.delete(key);
      }
    }
  }
}

/** The Set-Cookie value for a session on one copy's path: HttpOnly, SameSite=Strict, Secure on https. */
export function readonlySessionCookie(token: string, session: string, secure: boolean): string {
  return [
    `${READONLY_SESSION_COOKIE}=${session}`,
    `Path=${READONLY_ROUTE_PREFIX}/${token}`,
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    "HttpOnly",
    "SameSite=Strict",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

export function resetReadonlySigninForTests(): void {
  codes.clear();
  sessions.clear();
}
