/**
 * Each account row's last sign-in attempt that did not succeed, read back from
 * the durable trail, so the Providers card can say so after the sign-in window
 * has gone.
 *
 * The sign-in window answers a failure in its own words while it is open. When
 * it is closed first (the operator navigated away, the tab reloaded, the
 * connection dropped mid-call), that answer reaches nobody, and the card used
 * to look exactly as it did before the attempt. The trail already records how
 * every sign-in ended (oauth-connect-trail.ts), so this reads it rather than
 * keeping a second record: an attempt started from a row, then a failure with
 * its code, or no end at all once the pending session's window has passed.
 * A later success for the row, from any start, clears it.
 *
 * Best effort by design: a missing or unreadable trail means no note, never a
 * failed status read.
 */

import fs from "node:fs";
import {
  OAUTH_CONNECT_FAILURE_CODES,
  OAUTH_CONNECT_FAILURE_SUMMARIES,
  type OAuthConnectFailureCode,
} from "./oauth-connect-codes.js";
import { oauthDiagnosticLogPath } from "./oauth-debug-log.js";
import { OAUTH_SESSION_TTL_MS } from "./oauth-start.js";

export type LastSignInAttempt = {
  /** When it failed, or when the attempt that never finished began (ISO). */
  at: string;
  status: "failed" | "unfinished";
  code?: OAuthConnectFailureCode;
  /** A clause for the card: "Last sign-in failed at 11:05: <summary>." */
  summary: string;
};

/** How long a card keeps saying so. A day covers "I tried this morning". */
export const LAST_SIGN_IN_WINDOW_MS = 24 * 60 * 60 * 1000;

/** How much of the trail's end is read: about two days of a busy tenant's
 * refresh and sign-in events, comfortably more than the window. */
const TRAIL_TAIL_BYTES = 256 * 1024;

const UNFINISHED_SUMMARY = "it was started but never finished";

type TrailEvent = {
  ts?: unknown;
  event?: unknown;
  source?: unknown;
  profileId?: unknown;
  originProfileId?: unknown;
  code?: unknown;
};

const FAILURE_CODES = new Set<string>(OAUTH_CONNECT_FAILURE_CODES);

function failureCode(value: unknown): OAuthConnectFailureCode {
  return typeof value === "string" && FAILURE_CODES.has(value) ? (value as OAuthConnectFailureCode) : "internal_error";
}

/** Fold trail events, oldest first, into each row's standing last attempt. Pure. */
export function foldLastSignInAttempts(events: Iterable<TrailEvent>, now: number): Map<string, LastSignInAttempt> {
  const open = new Map<string, { at: number; code?: OAuthConnectFailureCode }>();
  for (const event of events) {
    if (event.source !== "oauth_connect" || typeof event.ts !== "string") {
      continue;
    }
    const at = Date.parse(event.ts);
    if (!Number.isFinite(at)) {
      continue;
    }
    const origin = typeof event.originProfileId === "string" ? event.originProfileId : undefined;
    if (event.event === "oauth_connect_attempt" && origin) {
      open.set(origin, { at });
    } else if (event.event === "oauth_connect_FAILED" && origin) {
      open.set(origin, { at, code: failureCode(event.code) });
    } else if (event.event === "oauth_connect_success") {
      if (origin) {
        open.delete(origin);
      }
      if (typeof event.profileId === "string") {
        open.delete(event.profileId);
      }
    }
  }
  const attempts = new Map<string, LastSignInAttempt>();
  for (const [profileId, entry] of open) {
    if (now - entry.at > LAST_SIGN_IN_WINDOW_MS) {
      continue;
    }
    const at = new Date(entry.at).toISOString();
    if (entry.code) {
      attempts.set(profileId, {
        at,
        status: "failed",
        code: entry.code,
        summary: OAUTH_CONNECT_FAILURE_SUMMARIES[entry.code],
      });
    } else if (now - entry.at > OAUTH_SESSION_TTL_MS) {
      // Only once its session can no longer be redeemed: before that, the
      // operator may still be on the provider's page.
      attempts.set(profileId, { at, status: "unfinished", summary: UNFINISHED_SUMMARY });
    }
  }
  return attempts;
}

function readTrailTail(file: string, size: number): TrailEvent[] {
  const length = Math.min(size, TRAIL_TAIL_BYTES);
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buffer, 0, length, size - length);
  } finally {
    fs.closeSync(fd);
  }
  const lines = buffer.toString("utf8").split("\n");
  // A read that starts mid-file starts mid-line.
  if (length < size) {
    lines.shift();
  }
  const events: TrailEvent[] = [];
  for (const line of lines) {
    if (!line.includes('"oauth_connect"')) {
      continue;
    }
    try {
      events.push(JSON.parse(line) as TrailEvent);
    } catch {
      // A torn line; skip it.
    }
  }
  return events;
}

let cached: { stamp: string; events: TrailEvent[] } | undefined;

/** Every row's standing last attempt, keyed by profile id. Never throws. */
export function readLastSignInAttempts(now = Date.now()): Map<string, LastSignInAttempt> {
  try {
    const file = oauthDiagnosticLogPath();
    const stat = fs.statSync(file);
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    if (cached?.stamp !== stamp) {
      cached = { stamp, events: readTrailTail(file, stat.size) };
    }
    return foldLastSignInAttempts(cached.events, now);
  } catch {
    return new Map();
  }
}
