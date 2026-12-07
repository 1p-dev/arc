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

type ConnectionRotation = { current: string; retired: Set<string> };

type RotationState = {
  /** Retired fingerprint -> the connection that retired it. */
  byRetired: Map<string, string>;
  /** Connection profile id (`cliproxy:default`) -> its current key and every fingerprint it retired. */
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

/**
 * Record that `connectionProfileId` now uses `currentKey`, and that `retiredKey` is no longer to be sent. Every key the
 * connection retired before now maps to `currentKey` too. Rolling a rotation back is the same call the other way round.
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
  const entry = byConnection.get(connection) ?? { current: currentKey, retired: new Set<string>() };
  const retiredPrint = routerKeyFingerprint(retiredKey);
  const currentPrint = routerKeyFingerprint(currentKey);
  entry.retired.add(retiredPrint);
  // A key put back (a rollback) is current again, not retired.
  entry.retired.delete(currentPrint);
  if (byRetired.get(currentPrint) === connection) {
    byRetired.delete(currentPrint);
  }
  entry.current = currentKey;
  byConnection.set(connection, entry);
  byRetired.set(retiredPrint, connection);
}

/** Drop everything held for `connectionProfileId` (its router connection was removed). */
export function forgetRouterKeyRotation(connectionProfileId: string): void {
  const connection = connectionProfileId.trim();
  const { byRetired, byConnection } = state();
  const entry = byConnection.get(connection);
  if (!entry) {
    return;
  }
  for (const print of entry.retired) {
    if (byRetired.get(print) === connection) {
      byRetired.delete(print);
    }
  }
  byConnection.delete(connection);
}

/**
 * The key to send instead of `value`, when `value` is a router key Arc retired; undefined when `value` is not one.
 * With `connectionProfileId`, only that connection's retirements count.
 */
export function currentRouterKeyFor(value: string | undefined, connectionProfileId?: string): string | undefined {
  const { byRetired, byConnection } = state();
  if (byRetired.size === 0 || typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const connection = byRetired.get(routerKeyFingerprint(value));
  if (!connection || (connectionProfileId !== undefined && connectionProfileId.trim() !== connection)) {
    return undefined;
  }
  return byConnection.get(connection)?.current;
}

/**
 * `options` with a retired router key in `apiKey` swapped for its connection's current key; the same object otherwise.
 * For the stream paths that send a call's own key as it is (a call on the router connection itself).
 */
export function swapRetiredRouterKey<T extends { apiKey?: unknown } | undefined>(options: T): T {
  const apiKey = options?.apiKey; // secret-scan-ok: a call option read, not a value
  const current = typeof apiKey === "string" ? currentRouterKeyFor(apiKey) : undefined;
  return current && options ? { ...options, apiKey: current } : options;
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
