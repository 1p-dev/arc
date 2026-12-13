/**
 * A router client key Arc rotated, and the key that replaced it (T-1206).
 *
 * Rotating a router's client key (`providers` action=connect_router `rotate: true`) adds the new key on the router
 * beside the old one, switches Arc over, and only then removes the old one. "Switches Arc over" is more than the Vault
 * item: a run that started before the rotation resolved its key once and keeps sending it on every call (the run's
 * `apiKey`, its copy of the auth store, the frozen secrets snapshot). On 6 Dec 2026 those runs kept the old key for
 * about two minutes after the router had dropped it, and every one of their calls was answered 401.
 *
 * So the rotation is recorded here, and every send path asks this map before a router key leaves:
 * `resolveOutboundTransport` (every router account's call) and the direct stream paths (`swapRetiredRouterKey`, a call
 * on the router connection itself). A key whose fingerprint was retired is swapped for its connection's current key.
 *
 * What is held: retired keys by their SHA-256 fingerprint only, never their value; the current key's value, in this
 * process's memory only, as the secrets snapshot and the bound-credential guard already hold it. Nothing here is
 * logged, returned to a caller other than the send path, or written anywhere; a restart drops it, and with it every run
 * that could still hold a retired key.
 */

import { createHash } from "node:crypto";

type ConnectionRotation = {
  current?: string;
  /** Fingerprints retired on the CURRENT router -> swap to `current`. */
  swapped: Set<string>;
  /** Fingerprints retired when moving away from a PREVIOUS router -> always fail closed (`retired_no_successor`). */
  blocked: Set<string>;
};

export type RouterKeyResolution =
  | { status: "active" }
  | { status: "swapped"; currentKey: string }
  | { status: "retired_no_successor"; connectionProfileId: string };

/** Thrown when a direct stream call carries a router key retired by moving to a different router (T-1212). */
export class RouterKeyRetiredError extends Error {
  readonly connectionProfileId: string;

  constructor(connectionProfileId: string) {
    super(
      `The previous client key for router connection ${connectionProfileId} was retired when the router changed; this call was not sent.`,
    );
    this.name = "RouterKeyRetiredError";
    this.connectionProfileId = connectionProfileId;
  }
}

type RotationState = {
  /** Retired fingerprint -> the connection that retired it. */
  byRetired: Map<string, string>;
  /** Connection profile id (`cliproxy:default`) -> its current key and retired fingerprints. */
  byConnection: Map<string, ConnectionRotation>;
  /** Connections with a rotation under way in this process (`beginRouterKeyRotation`). */
  rotating: Set<string>;
};

const STATE_KEY = Symbol.for("player-one.routerKeyRotation");

function state(): RotationState {
  const holder = globalThis as unknown as Record<symbol, RotationState | undefined>;
  let current = holder[STATE_KEY];
  if (!current) {
    current = { byRetired: new Map(), byConnection: new Map(), rotating: new Set() };
    holder[STATE_KEY] = current;
  }
  return current;
}

/** The fingerprint a retired key is known by: SHA-256 of the trimmed value, hex. */
export function routerKeyFingerprint(value: string): string {
  return createHash("sha256").update(value.trim(), "utf8").digest("hex");
}

function emptyEntry(): ConnectionRotation {
  return { current: undefined, swapped: new Set<string>(), blocked: new Set<string>() };
}

/**
 * Record that `connectionProfileId` now uses `currentKey`, and that `retiredKey` is no longer to be sent.
 * Every key the connection retired on this SAME router now maps to `currentKey` too. Keys previously
 * blocked by moving away from an earlier router stay blocked (`retired_no_successor`) and are never
 * rewritten to carry this router's key. Rolling a rotation back is the same call the other way round.
 */
export function recordRouterKeyRotation(params: {
  connectionProfileId: string;
  retiredKey: string;
  currentKey: string;
}): void {
  const connection = params.connectionProfileId.trim();
  const retiredKey = params.retiredKey.trim();
  const currentKey = params.currentKey.trim();
  if (!connection || !retiredKey || !currentKey || retiredKey === currentKey) {
    return;
  }
  const { byRetired, byConnection } = state();
  const entry = byConnection.get(connection) ?? emptyEntry();
  const retiredPrint = routerKeyFingerprint(retiredKey);
  const currentPrint = routerKeyFingerprint(currentKey);
  entry.blocked.delete(retiredPrint);
  entry.swapped.add(retiredPrint);
  // A key put back (a rollback) is current again, not retired.
  entry.swapped.delete(currentPrint);
  entry.blocked.delete(currentPrint);
  if (byRetired.get(currentPrint) === connection) {
    byRetired.delete(currentPrint);
  }
  entry.current = currentKey;
  byConnection.set(connection, entry);
  byRetired.set(retiredPrint, connection);
}

/**
 * Record a router address/endpoint move for `connectionProfileId` (T-1212).
 *
 * - Moves any previously rotated keys on the old router into `blocked` and drops `current` so no old-router
 *   key is ever rewritten to carry the new router's key.
 * - Un-retires `currentKey` (if provided) so keeping the same key on a new hostname or moving back to an
 *   earlier router/key (`A(K1) -> B(KB) -> A(K1)`) immediately works without a restart.
 * - Retires `retiredKey` with no successor ONLY when it differs from `currentKey`, so an in-flight call
 *   carrying an old router's key fails closed instead of reaching the new router.
 */
export function recordRouterKeyRetired(params: {
  connectionProfileId: string;
  retiredKey?: string;
  currentKey?: string;
}): void {
  const connection = params.connectionProfileId.trim();
  const retiredKey = params.retiredKey?.trim() ?? "";
  const currentKey = params.currentKey?.trim() ?? "";
  if (!connection) {
    return;
  }
  const { byRetired, byConnection } = state();
  const entry = byConnection.get(connection) ?? emptyEntry();
  // Every key swapped on the previous router must now fail closed instead of swapping onto the new router.
  for (const print of entry.swapped) {
    entry.blocked.add(print);
    byRetired.set(print, connection);
  }
  entry.swapped.clear();
  entry.current = undefined;

  const currentPrint = currentKey ? routerKeyFingerprint(currentKey) : undefined;
  if (currentPrint) {
    entry.swapped.delete(currentPrint);
    entry.blocked.delete(currentPrint);
    if (byRetired.get(currentPrint) === connection) {
      byRetired.delete(currentPrint);
    }
  }

  const retiredPrint = retiredKey ? routerKeyFingerprint(retiredKey) : undefined;
  if (retiredPrint && retiredPrint !== currentPrint) {
    entry.blocked.add(retiredPrint);
    byRetired.set(retiredPrint, connection);
  }

  if (entry.swapped.size > 0 || entry.blocked.size > 0) {
    byConnection.set(connection, entry);
  } else {
    byConnection.delete(connection);
  }
}

/**
 * Ensure `currentKey` is active on `connectionProfileId` after a same-router reconnect where the key did
 * not change, while preserving any `blocked` fingerprints retired by an earlier router move (P3-5 / T-1212).
 */
export function unretireRouterKey(params: { connectionProfileId: string; currentKey?: string }): void {
  const connection = params.connectionProfileId.trim();
  const currentKey = params.currentKey?.trim() ?? "";
  if (!connection) {
    return;
  }
  const { byRetired, byConnection } = state();
  const entry = byConnection.get(connection);
  if (!entry) {
    return;
  }
  if (currentKey) {
    const currentPrint = routerKeyFingerprint(currentKey);
    entry.swapped.delete(currentPrint);
    entry.blocked.delete(currentPrint);
    if (byRetired.get(currentPrint) === connection) {
      byRetired.delete(currentPrint);
    }
    if (entry.swapped.size > 0) {
      entry.current = currentKey;
    }
  }
  if (entry.swapped.size === 0 && entry.blocked.size === 0) {
    byConnection.delete(connection);
  }
}

/** Drop everything held for `connectionProfileId` (its router connection was removed). */
export function forgetRouterKeyRotation(connectionProfileId: string): void {
  const connection = connectionProfileId.trim();
  const { byRetired, byConnection } = state();
  const entry = byConnection.get(connection);
  if (!entry) {
    return;
  }
  for (const print of entry.swapped) {
    if (byRetired.get(print) === connection) {
      byRetired.delete(print);
    }
  }
  for (const print of entry.blocked) {
    if (byRetired.get(print) === connection) {
      byRetired.delete(print);
    }
  }
  byConnection.delete(connection);
}

/**
 * Inspect whether `value` is active, swapped to a newer key on the same router, or retired with no
 * successor (the connection moved to a different router). With `connectionProfileId`, only that
 * connection's retirements count.
 */
export function resolveRouterKeyState(value: string | undefined, connectionProfileId?: string): RouterKeyResolution {
  const { byRetired, byConnection } = state();
  if (byRetired.size === 0 || typeof value !== "string" || !value.trim()) {
    return { status: "active" };
  }
  const print = routerKeyFingerprint(value);
  const connection = byRetired.get(print);
  if (!connection || (connectionProfileId !== undefined && connectionProfileId.trim() !== connection)) {
    return { status: "active" };
  }
  const entry = byConnection.get(connection);
  if (!entry) {
    return { status: "active" };
  }
  if (entry.blocked.has(print)) {
    return { status: "retired_no_successor", connectionProfileId: connection };
  }
  if (entry.swapped.has(print) && entry.current) {
    return { status: "swapped", currentKey: entry.current };
  }
  return { status: "retired_no_successor", connectionProfileId: connection };
}

/**
 * The key to send instead of `value`, when `value` is a router key Arc rotated on the same router;
 * undefined when `value` is not one (or was retired with no successor).
 * With `connectionProfileId`, only that connection's retirements count.
 */
export function currentRouterKeyFor(value: string | undefined, connectionProfileId?: string): string | undefined {
  const resolved = resolveRouterKeyState(value, connectionProfileId);
  return resolved.status === "swapped" ? resolved.currentKey : undefined;
}

/**
 * `options` with a retired router key in `apiKey` swapped for its connection's current key; the same object otherwise.
 * Fails closed (`RouterKeyRetiredError`) when `apiKey` was retired with no successor (moved to a different router).
 * For the stream paths that send a call's own key as it is (a call on the router connection itself).
 */
export function swapRetiredRouterKey<T extends { apiKey?: unknown } | undefined>(options: T): T {
  const apiKey = options?.apiKey; // secret-scan-ok: a call option read, not a value
  if (typeof apiKey !== "string") {
    return options;
  }
  const resolved = resolveRouterKeyState(apiKey);
  if (resolved.status === "retired_no_successor") {
    throw new RouterKeyRetiredError(resolved.connectionProfileId);
  }
  return resolved.status === "swapped" && options ? { ...options, apiKey: resolved.currentKey } : options; // secret-scan-ok: swapped runtime key
}

/**
 * Claim `connectionProfileId` for one rotation. Returns the release, or undefined when a rotation of that connection is
 * already under way in this process.
 */
export function beginRouterKeyRotation(connectionProfileId: string): (() => void) | undefined {
  const connection = connectionProfileId.trim();
  const { rotating } = state();
  if (rotating.has(connection)) {
    return undefined;
  }
  rotating.add(connection);
  let released = false;
  return () => {
    if (!released) {
      released = true;
      rotating.delete(connection);
    }
  };
}

/** For tests: forget every rotation, and every claim. */
export function resetRouterKeyRotationsForTests(): void {
  const { byRetired, byConnection, rotating } = state();
  byRetired.clear();
  byConnection.clear();
  rotating.clear();
}
