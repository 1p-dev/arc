/**
 * App credentials: the short-lived key one open Arc app connects to the gateway with, as its own client.
 *
 * The operator's page mints one for an app it is about to show (`apps.session.mint`, `app-session-rpc.ts`) and opens
 * a second gateway connection with it (`auth.appCredential` on the connect frame). The app's sandboxed frame never
 * holds it: the page relays the frame's requests over its own copy of the connection. The runtime sees one client per
 * open app, with the scopes written here and not the ones a connect frame asks for.
 *
 * - `appcred_<32 hex>`, 128 random bits, held in memory only: a gateway restart ends every one, and the page mints
 *   again.
 * - Bound to one app (`source`, `name`, `projectId`), to the app's instance id (`app_<32 hex>`, the address its files
 *   are served under, `app-serve.ts`) and to the device that minted it. The instance ends with its credential.
 * - Scoped to one project (`scopeProjectId`): the one the operator's page opened an Arc app in, the Default Project
 *   when it named none, and always its own for a project's app. The app reaches that whole project and nothing in
 *   another (decision D-eb4868af24c2, 23 Nov 2026; `permissions/project-fence.ts`).
 * - The scopes of the device that minted it, for this installation's apps (`appScopesAtMint`, owned with the rest of
 *   what an app may do by `permissions/`): they are the operator, like the UI (Frank, 24 Nov 2026, 23:00-23:03), and
 *   never more than that device (R7-1). Read and write only (`APP_CREDENTIAL_SCOPES`) for any other app.
 * - Fifteen minutes from its last renewal. `renew` extends the same credential; a credential past its expiry is gone
 *   and is never renewed.
 * - Ended early when its app is removed (`revokeForApp`), when the device that minted it is removed or revoked
 *   (`revokeForDevice`, from `closeDeviceConnections`), or on purpose (`revoke`). Every ending, expiry included, is
 *   told to the `onRevoke` listeners, which close the app's live sockets (`gateway/app-connections.ts`).
 *
 * A leaf on purpose: the connect handler and the method gate import it, so it imports nothing but the app
 * permissions (themselves a leaf), the app and project types and the global singleton. The clock, the random source and the sweep timer are deps.
 */

import { randomBytes } from "node:crypto";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { APP_CREDENTIAL_SCOPES } from "./permissions/index.js";
import type { AppRef } from "./types.js";

export const APP_CREDENTIAL_PATTERN = /^appcred_[0-9a-f]{32}$/;
export const APP_INSTANCE_ID_PATTERN = /^app_[0-9a-f]{32}$/;
export const APP_CREDENTIAL_TTL_MS = 15 * 60 * 1000;
/** The most live credentials at once; past it the least recently renewed ends. One per open app is the use. */
export const APP_CREDENTIAL_CAP = 256;
/** How often ended credentials are swept, so a socket left open past its expiry is closed within this. */
export const APP_CREDENTIAL_SWEEP_MS = 30 * 1000;

/** What a connection authenticated with an app credential carries in `client.internal.app`. */
export type AppConnectionMark = {
  source: AppRef["source"];
  name: string;
  projectId?: string;
  /** The project the app was opened in (`AppCredentialRecord.scopeProjectId`): the one its calls are held to until a call says otherwise. */
  scopeProjectId: string;
  /**
   * The project this connection last held: the one the app's host stamped on its latest call (`apps/permissions/`).
   * Events follow it. Absent until a call carries one. Never set by the app, whose frames reach the gateway only
   * through its host page.
   */
  currentProjectId?: string;
  /** The app's title from its manifest, as minted (`AppCredentialRecord.title`): what an answer it gives is marked with. */
  title?: string;
  credential: string;
  /**
   * The device that minted the credential carried owner authority (`AppCredentialRecord.mintedByOwner`). An app never
   * gets more than the device that opened it: only then may it act as the owner (`apps/permissions/access.ts`).
   */
  mintedByOwner?: true;
  /**
   * Whether this connection was minted for a stored `scope: "site"` page item (`apps.pages`), verified by
   * `apps.session.mint` from server-stored pages (never from a frame or request claim).
   */
  siteWide?: true;
  /** The stored page id that granted `siteWide` at mint (used for live revocation checks). */
  siteWidePageId?: string;
  /** The stored page item id that granted `siteWide` at mint (used for live revocation checks). */
  siteWideItemId?: string;
};

export type AppCredentialRecord = {
  credential: string;
  ref: AppRef;
  title: string;
  instanceId: string;
  /** The project the app was opened in: a project's app's own, or the one the page named for an Arc app. */
  scopeProjectId: string;
  scopes: readonly string[];
  mintedByDeviceId?: string;
  /** The minting connection carried owner authority (`connectionCarriesOwnerAuthority`), read once, at mint. */
  mintedByOwner?: true;
  /** Set only when `apps.session.mint` verified a stored `scope: "site"` item for `ref` in `apps.pages`. */
  siteWide?: true;
  siteWidePageId?: string;
  siteWideItemId?: string;
  mintedAt: number;
  expiresAt: number;
};

export type AppCredentialEndReason =
  | "revoked"
  | "expired"
  | "app-removed"
  | "device-revoked"
  | "evicted"
  | "shutdown"
  | "scope-changed";
export type AppCredentialEnded = { record: AppCredentialRecord; reason: AppCredentialEndReason };
export type AppCredentialListener = (ended: readonly AppCredentialEnded[]) => void;

export type AppCredentialDeps = {
  now?: () => number;
  randomHex?: () => string;
  ttlMs?: number;
  cap?: number;
  /** Starts the sweep; answers a stop. Tests pass one that does nothing and call `sweep` themselves. */
  startSweep?: (sweep: () => void) => () => void;
};

export type AppCredentialStore = {
  /** `scopeProjectId` is read for an Arc app only (the Default Project when absent); a project's app is its own. */
  mint: (input: {
    ref: AppRef;
    title: string;
    mintedByDeviceId?: string;
    mintedByOwner?: boolean;
    scopeProjectId?: string;
    /** The credential's scopes (`appScopesAtMint`); read and write when absent. */
    scopes?: readonly string[];
    siteWide?: boolean;
    siteWidePageId?: string;
    siteWideItemId?: string;
  }) => AppCredentialRecord;
  /** Extends a live credential by a whole lifetime; null when it is unknown or has ended. */
  renew: (credential: string) => AppCredentialRecord | null;
  /** The live record, or undefined when the value is not a credential, is unknown, or has ended. */
  get: (credential: unknown) => AppCredentialRecord | undefined;
  isLive: (credential: unknown) => boolean;
  /** The live record whose instance id this is, for serving the app's files. */
  getByInstance: (instanceId: unknown) => AppCredentialRecord | undefined;
  revoke: (credential: string) => boolean;
  revokeForApp: (ref: AppRef) => number;
  revokeForDevice: (deviceId: string) => number;
  /** Ends every live site-wide credential for which `keep(record)` returns false (used when page scopes change). */
  revokeSiteWideUnless: (keep: (record: AppCredentialRecord) => boolean) => number;
  revokeAll: () => number;
  /** Ends every credential past its expiry, telling the listeners. */
  sweep: () => number;
  onRevoke: (listener: AppCredentialListener) => () => void;
  size: () => number;
};

const sameRef = (a: AppRef, b: AppRef): boolean =>
  a.source === b.source &&
  a.name === b.name &&
  (a.source === "arc" || (b.source === "project" && a.projectId === b.projectId));

const defaultStartSweep = (sweep: () => void): (() => void) => {
  const timer = setInterval(sweep, APP_CREDENTIAL_SWEEP_MS);
  timer.unref?.();
  return () => clearInterval(timer);
};

export function createAppCredentialStore(deps: AppCredentialDeps = {}): AppCredentialStore {
  const now = deps.now ?? Date.now;
  const randomHex = deps.randomHex ?? (() => randomBytes(16).toString("hex"));
  const ttlMs = deps.ttlMs ?? APP_CREDENTIAL_TTL_MS;
  const cap = deps.cap ?? APP_CREDENTIAL_CAP;
  const startSweep = deps.startSweep ?? defaultStartSweep;
  /** Insertion order is renewal order: a renew deletes and sets again, so the first entry is the stalest. */
  const byCredential = new Map<string, AppCredentialRecord>();
  const byInstance = new Map<string, string>();
  const listeners = new Set<AppCredentialListener>();
  let stopSweep: (() => void) | null = null;

  function tell(ended: AppCredentialEnded[]): void {
    if (ended.length === 0) {
      return;
    }
    for (const listener of listeners) {
      try {
        listener(ended);
      } catch {
        // A listener's fault must not keep the others from closing their sockets.
      }
    }
  }

  function drop(record: AppCredentialRecord): void {
    byCredential.delete(record.credential);
    byInstance.delete(record.instanceId);
    if (byCredential.size === 0 && stopSweep) {
      stopSweep();
      stopSweep = null;
    }
  }

  function endWhere(match: (record: AppCredentialRecord) => boolean, reason: AppCredentialEndReason): number {
    const ended: AppCredentialEnded[] = [];
    // Deleting the entry in hand while iterating a Map is safe: the iterator skips what is gone.
    for (const record of byCredential.values()) {
      if (match(record)) {
        drop(record);
        ended.push({ record, reason });
      }
    }
    tell(ended);
    return ended.length;
  }

  /** Expired is a positive test: a finite clock past a finite expiry. A clock that is not a number ends nothing. */
  const isExpired = (record: AppCredentialRecord, at: number): boolean =>
    Number.isFinite(at) && Number.isFinite(record.expiresAt) && at >= record.expiresAt;

  function live(credential: unknown): AppCredentialRecord | undefined {
    if (typeof credential !== "string" || !APP_CREDENTIAL_PATTERN.test(credential)) {
      return undefined;
    }
    const record = byCredential.get(credential);
    if (!record) {
      return undefined;
    }
    const at = now();
    // A clock that is not a number cannot say the credential is still good, so it is refused, and kept: the sweep
    // ends only what it can positively show has expired.
    if (!Number.isFinite(at)) {
      return undefined;
    }
    if (isExpired(record, at)) {
      drop(record);
      tell([{ record, reason: "expired" }]);
      return undefined;
    }
    return record;
  }

  function sweep(): number {
    const at = now();
    return endWhere((record) => isExpired(record, at), "expired");
  }

  function freshId(prefix: string, taken: (id: string) => boolean): string {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const id = `${prefix}${randomHex()}`;
      if (!taken(id)) {
        return id;
      }
    }
    throw new Error("app credential id source repeated itself");
  }

  return {
    mint({
      ref,
      title,
      mintedByDeviceId,
      mintedByOwner,
      scopeProjectId,
      scopes,
      siteWide,
      siteWidePageId,
      siteWideItemId,
    }) {
      const at = now();
      if (!Number.isFinite(at)) {
        throw new Error("app credential clock is not a number");
      }
      const record: AppCredentialRecord = {
        credential: freshId("appcred_", (id) => byCredential.has(id) || !APP_CREDENTIAL_PATTERN.test(id)),
        ref: { ...ref },
        title,
        instanceId: freshId("app_", (id) => byInstance.has(id) || !APP_INSTANCE_ID_PATTERN.test(id)),
        scopeProjectId: ref.source === "project" ? ref.projectId : (scopeProjectId ?? DEFAULT_PROJECT_ID),
        scopes: [...(scopes ?? APP_CREDENTIAL_SCOPES)],
        ...(mintedByDeviceId ? { mintedByDeviceId } : {}),
        ...(mintedByOwner === true ? { mintedByOwner: true as const } : {}),
        ...(siteWide === true ? { siteWide: true as const } : {}),
        ...(siteWide === true && siteWidePageId ? { siteWidePageId } : {}),
        ...(siteWide === true && siteWideItemId ? { siteWideItemId } : {}),
        mintedAt: at,
        expiresAt: at + ttlMs,
      };
      byCredential.set(record.credential, record);
      byInstance.set(record.instanceId, record.credential);
      const evicted: AppCredentialEnded[] = [];
      while (byCredential.size > cap) {
        const oldest = byCredential.values().next().value;
        if (!oldest) {
          break;
        }
        drop(oldest);
        evicted.push({ record: oldest, reason: "evicted" });
      }
      stopSweep ??= startSweep(sweep);
      tell(evicted);
      return record;
    },
    renew(credential) {
      const record = live(credential);
      if (!record) {
        return null;
      }
      record.expiresAt = now() + ttlMs;
      byCredential.delete(record.credential);
      byCredential.set(record.credential, record);
      return record;
    },
    get: live,
    isLive: (credential) => live(credential) !== undefined,
    getByInstance(instanceId) {
      if (typeof instanceId !== "string" || !APP_INSTANCE_ID_PATTERN.test(instanceId)) {
        return undefined;
      }
      const held = byInstance.get(instanceId);
      return held ? live(held) : undefined;
    },
    revoke: (credential) => endWhere((record) => record.credential === credential, "revoked") > 0,
    revokeForApp: (ref) => endWhere((record) => sameRef(record.ref, ref), "app-removed"),
    revokeForDevice: (deviceId) =>
      deviceId ? endWhere((record) => record.mintedByDeviceId === deviceId, "device-revoked") : 0,
    revokeSiteWideUnless: (keep) => endWhere((record) => record.siteWide === true && !keep(record), "scope-changed"),
    revokeAll: () => endWhere(() => true, "shutdown"),
    sweep,
    onRevoke(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    size: () => byCredential.size,
  };
}

const APP_CREDENTIAL_STORE = Symbol.for("player-one.apps.credentialStore");

/**
 * The runtime's one store. On `globalThis`, keyed by `Symbol.for`, because the connect handler, the method gate and
 * the file route can each load this module in a different graph, and a credential minted by one must be found by all.
 */
export function getAppCredentialStore(): AppCredentialStore {
  return resolveGlobalSingleton(APP_CREDENTIAL_STORE, () => createAppCredentialStore());
}
