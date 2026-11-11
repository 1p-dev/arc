/**
 * What a lock request may say, checked once where it comes in (the lock tool
 * and the gateway's `locks.*` methods). Refusals are values with a sentence;
 * the store trusts what passes.
 */

import { LOCK_KINDS, LOCK_WAKE_MODES, type LockKind, type LockWakeMode } from "./types.js";

export const LOCK_LIMITS = {
  resourceChars: 120,
  reasonChars: 300,
  taskChars: 200,
  /** lock.sh's claim default, and a ceiling of a day: a long hold is a longer outage when its session dies. */
  defaultTtlMinutes: 60,
  maxTtlMinutes: 24 * 60,
  /** lock.sh's run default: two hours clears the longest run this repository has. */
  defaultWaitMinutes: 120,
  maxWaitMinutes: 24 * 60,
  maxSeats: 1_000,
} as const;

/**
 * A character a one-line name must not hide: C0 and C1 controls, DEL, the
 * zero-width and bidirectional marks, the line and paragraph separators and
 * the byte-order mark. Two names that differ only by one of these would look
 * like one lock and be two.
 */
function hasControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff
    ) {
      return true;
    }
  }
  return false;
}

/** Length in code points, so an emoji counts once. */
function codePoints(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0xd800 || code > 0xdbff) {
      count += 1;
    }
  }
  return count;
}

export type LockRefusal = { error: string };

function text(value: unknown, field: string, max: number, required: boolean): string | undefined | LockRefusal {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim() && !required)) {
    return required ? { error: `${field} is required` } : undefined;
  }
  if (typeof value !== "string") {
    return { error: `${field} must be text` };
  }
  const trimmed = value.normalize("NFC").trim();
  if (!trimmed) {
    return { error: `${field} is required` };
  }
  if (codePoints(trimmed) > max) {
    return { error: `${field} must be at most ${max} characters` };
  }
  if (hasControl(trimmed)) {
    return { error: `${field} must be one line, with no control or invisible characters` };
  }
  return trimmed;
}

function isRefusal(value: unknown): value is LockRefusal {
  return typeof value === "object" && value !== null && "error" in value;
}

/** A resource name: one line, trimmed, case folded, so `Machine:Box` and `machine:box` are one lock. */
export function readLockResource(value: unknown): string | LockRefusal {
  const resource = text(value, "resource", LOCK_LIMITS.resourceChars, true);
  return isRefusal(resource) ? resource : (resource as string).toLowerCase();
}

function minutes(value: unknown, field: string, fallback: number, max: number): number | LockRefusal {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > max) {
    return { error: `${field} must be a number of minutes above 0 and at most ${max}` };
  }
  return value;
}

export type LockClaimInput = {
  resource: string;
  kind: LockKind;
  seats?: number;
  reason: string;
  task?: string;
  ttlMs: number;
  waitMs: number;
  wakeMode: LockWakeMode;
};

export function readLockClaim(params: Record<string, unknown>): LockClaimInput | LockRefusal {
  const resource = readLockResource(params.resource);
  if (isRefusal(resource)) {
    return resource;
  }
  const reason = text(params.reason, "reason", LOCK_LIMITS.reasonChars, true);
  if (isRefusal(reason)) {
    return reason;
  }
  const task = text(params.task, "task", LOCK_LIMITS.taskChars, false);
  if (isRefusal(task)) {
    return task;
  }
  const kind = params.kind ?? "exclusive";
  if (!(LOCK_KINDS as readonly unknown[]).includes(kind)) {
    return { error: `kind must be ${LOCK_KINDS.join(" or ")}` };
  }
  const wakeMode = params.on_expire ?? "wake";
  if (!(LOCK_WAKE_MODES as readonly unknown[]).includes(wakeMode)) {
    return { error: `on_expire must be ${LOCK_WAKE_MODES.join(" or ")}` };
  }
  let seats: number | undefined;
  if (params.seats !== undefined && params.seats !== null) {
    if (kind !== "shared") {
      return { error: "seats is for a shared claim only" };
    }
    if (typeof params.seats !== "number" || !Number.isInteger(params.seats) || params.seats < 1) {
      return { error: "seats must be a whole number of at least 1" };
    }
    if (params.seats > LOCK_LIMITS.maxSeats) {
      return { error: `seats must be at most ${LOCK_LIMITS.maxSeats}` };
    }
    seats = params.seats;
  }
  const ttl = minutes(params.ttl_minutes, "ttl_minutes", LOCK_LIMITS.defaultTtlMinutes, LOCK_LIMITS.maxTtlMinutes);
  if (isRefusal(ttl)) {
    return ttl;
  }
  const wait = minutes(params.wait_minutes, "wait_minutes", LOCK_LIMITS.defaultWaitMinutes, LOCK_LIMITS.maxWaitMinutes);
  if (isRefusal(wait)) {
    return wait;
  }
  return {
    resource,
    kind: kind as LockKind,
    ...(seats === undefined ? {} : { seats }),
    reason: reason as string,
    ...(task ? { task } : {}),
    // At least a second, so a tiny fraction of a minute is a short claim rather than none.
    ttlMs: Math.max(1_000, Math.round(ttl * 60_000)),
    waitMs: Math.max(1_000, Math.round(wait * 60_000)),
    wakeMode: wakeMode as LockWakeMode,
  };
}

/** A break's reason: required, since a break is recorded and the holder is told it. */
export function readLockBreakReason(value: unknown): string | LockRefusal {
  const reason = text(value, "reason", LOCK_LIMITS.reasonChars, true);
  return isRefusal(reason) ? reason : (reason as string);
}

export { isRefusal as isLockRefusal };
