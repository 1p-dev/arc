import path from "node:path";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { createAsyncLock, readJsonFile, resolvePairingPaths, writeJsonAtomic } from "./pairing-files.js";
import { isPushAppId, isPushKind, type PushAppId, type PushKind } from "./push-apps.js";

/**
 * The phone apps' notification tokens, one file beside the pairing records.
 *
 * A registration binds a token to the paired device that sent it and to the
 * person signed in there. It lives in `devices/` with the pairing records, the
 * renewal keys and the sessions, so it shares their atomic writes, their
 * backup rule (a secret path that does not travel) and their reset.
 *
 * Three rules keep the file honest:
 *
 * - A device holds at most one token per kind and app. Registering again
 *   replaces it, which is what a phone does when Apple or Google hands it a
 *   new token.
 * - A token belongs to one device. A phone that was reinstalled comes back
 *   with a new device identity and often the same token; the new registration
 *   takes the token from the old row, so one phone is never notified twice.
 * - A registration never outlives its pairing. `device-pairing.ts` calls
 *   `removePushRegistrationsForDevices` from every place a paired row goes or
 *   a token is revoked, and the senders call `prunePushToken` when Apple or
 *   Google says a token is gone.
 *
 * The token is stored as it is: unlike a session token it has to be sent
 * again, so a digest would be useless. The file is written mode 0600.
 */

export type PushRegistration = {
  deviceId: string;
  /** The person signed in on the device when it registered, or null when the instance could not tell. */
  userId: string | null;
  token: string;
  kind: PushKind;
  appId: PushAppId;
  /** What the phone calls itself, for the logs and a later settings list. */
  deviceName?: string;
  locale?: string;
  /** The person asked for the reply's first line in the notification. The instance must allow it too. */
  preview: boolean;
  createdAtMs: number;
  updatedAtMs: number;
};

/**
 * The file holds two lists: the phones' own tokens, and the tokens of Live
 * Activities on those phones (`push-live-activities.ts`), which share the
 * file's lock, mode, backup rule and every removal path a device has.
 */
type PushRegistrationStateFile = { version: 1; registrations: PushRegistration[]; liveActivities?: unknown[] };

/** Both lists as read, the second still raw: `push-live-activities.ts` reads its own rows. */
export type PushStoreState = { registrations: PushRegistration[]; liveActivities: unknown[] };

const STATE_VERSION = 1;
const MAX_DEVICE_NAME_CHARS = 64;
const MAX_LOCALE_CHARS = 35;

const withLock = createAsyncLock();

/**
 * How many rows each file held when this process last read or wrote it. The
 * operator channel decides whether a request lists the phones without waiting
 * on a file read (`peekPushRegistrationCount`), and every read and write here
 * keeps the number true. Process-wide, because a second module graph that
 * removes a device's rows must move the same number.
 */
const knownCounts = resolveGlobalMap<string, number>(Symbol.for("player-one.push.registration-counts"));

/** The number of registrations as last read or written, or undefined before this process has looked. */
export function peekPushRegistrationCount(baseDir?: string): number | undefined {
  return knownCounts.get(resolvePushRegistrationsPath(baseDir));
}

export function resolvePushRegistrationsPath(baseDir?: string): string {
  return path.join(resolvePairingPaths(baseDir, "devices").dir, "push-registrations.json");
}

function optionalText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim().slice(0, maxChars);
  return trimmed.length > 0 ? trimmed : undefined;
}

function finiteMs(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
}

/** A stored row as this build reads it, or null for one it cannot use. */
function normalizeRecord(entry: unknown): PushRegistration | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const record = entry as Record<string, unknown>;
  const deviceId = typeof record.deviceId === "string" ? record.deviceId.trim() : "";
  const token = typeof record.token === "string" ? record.token : "";
  if (!deviceId || !token || !isPushKind(record.kind) || !isPushAppId(record.appId)) {
    return null;
  }
  const deviceName = optionalText(record.deviceName, MAX_DEVICE_NAME_CHARS);
  const locale = optionalText(record.locale, MAX_LOCALE_CHARS);
  return {
    deviceId,
    userId: typeof record.userId === "string" && record.userId.trim() ? record.userId.trim() : null,
    token,
    kind: record.kind,
    appId: record.appId,
    ...(deviceName ? { deviceName } : {}),
    ...(locale ? { locale } : {}),
    preview: record.preview === true,
    createdAtMs: finiteMs(record.createdAtMs),
    updatedAtMs: finiteMs(record.updatedAtMs),
  };
}

/** Both lists. Only under `withPushStoreLock`. */
export async function loadPushStore(baseDir?: string): Promise<PushStoreState> {
  const filePath = resolvePushRegistrationsPath(baseDir);
  const raw = await readJsonFile<PushRegistrationStateFile>(filePath);
  const holder = raw && typeof raw === "object" ? raw : undefined;
  const registrations = Array.isArray(holder?.registrations)
    ? holder.registrations.flatMap((entry) => normalizeRecord(entry) ?? [])
    : [];
  knownCounts.set(filePath, registrations.length);
  return { registrations, liveActivities: Array.isArray(holder?.liveActivities) ? holder.liveActivities : [] };
}

/** Write both lists. Only under `withPushStoreLock`. */
export async function persistPushStore(store: PushStoreState, baseDir?: string): Promise<void> {
  const filePath = resolvePushRegistrationsPath(baseDir);
  const state: PushRegistrationStateFile = {
    version: STATE_VERSION,
    registrations: store.registrations,
    ...(store.liveActivities.length > 0 ? { liveActivities: store.liveActivities } : {}),
  };
  await writeJsonAtomic(filePath, state, {
    mode: 0o600,
    ensureDirMode: 0o700,
    trailingNewline: true,
  });
  knownCounts.set(filePath, store.registrations.length);
}

/** The one lock over the file, for this module and `push-live-activities.ts`. */
export const withPushStoreLock = withLock;

/**
 * The Live Activity rows a removal also takes: every row of a device that
 * went, or the rows holding a token that went (only the named device's rows
 * when one is named). Read by field, so this module need not know the rest of
 * a row's shape.
 */
function keepActivities(
  rows: unknown[],
  gone: { deviceIds?: ReadonlySet<string>; token?: string; ofDevice?: string },
): unknown[] {
  return rows.filter((row) => {
    const record = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
    const deviceId = typeof record.deviceId === "string" ? record.deviceId : "";
    if (gone.deviceIds?.has(deviceId)) {
      return false;
    }
    const tokenGone = gone.token !== undefined && record.token === gone.token;
    return !(tokenGone && (gone.ofDevice === undefined || gone.ofDevice === deviceId));
  });
}

async function loadState(baseDir?: string): Promise<PushRegistration[]> {
  return (await loadPushStore(baseDir)).registrations;
}

export type RegisterPushTokenParams = {
  deviceId: string;
  userId: string | null;
  /** Already checked by `checkPushToken`: the store keeps what it is given. */
  token: string;
  kind: PushKind;
  appId: PushAppId;
  deviceName?: string;
  locale?: string;
  preview?: boolean;
  now?: number;
  baseDir?: string;
};

/**
 * Bind a token to a device. Safe to repeat: the same call twice leaves one
 * row, and a new token for the same device, kind and app replaces the old one.
 */
export async function registerPushToken(params: RegisterPushTokenParams): Promise<PushRegistration> {
  const deviceId = params.deviceId.trim();
  if (!deviceId) {
    throw new Error("deviceId required");
  }
  const now = params.now ?? Date.now();
  return await withLock(async () => {
    const store = await loadPushStore(params.baseDir);
    const all = store.registrations;
    const sameSlot = (row: PushRegistration) =>
      row.deviceId === deviceId && row.kind === params.kind && row.appId === params.appId;
    const sameToken = (row: PushRegistration) => row.token === params.token && row.kind === params.kind;
    const previous = all.find((row) => sameSlot(row) && sameToken(row)) ?? all.find(sameSlot);
    const deviceName = optionalText(params.deviceName, MAX_DEVICE_NAME_CHARS);
    const locale = optionalText(params.locale, MAX_LOCALE_CHARS);
    const next: PushRegistration = {
      deviceId,
      userId: params.userId,
      token: params.token, // secret-scan-ok: the caller's value passed on, no literal
      kind: params.kind,
      appId: params.appId,
      ...(deviceName ? { deviceName } : {}),
      ...(locale ? { locale } : {}),
      preview: params.preview === true,
      createdAtMs: previous?.createdAtMs ?? now,
      updatedAtMs: now,
    };
    const kept = all.filter((row) => !sameSlot(row) && !sameToken(row));
    await persistPushStore({ ...store, registrations: [...kept, next] }, params.baseDir);
    return next;
  });
}

/**
 * Drop one device's own token, a phone's or a Live Activity's. False for a
 * token the device does not hold, so one phone cannot switch off another's
 * notifications by naming its token.
 */
export async function unregisterPushToken(params: {
  deviceId: string;
  token: string;
  baseDir?: string;
}): Promise<boolean> {
  const deviceId = params.deviceId.trim();
  return await withLock(async () => {
    const store = await loadPushStore(params.baseDir);
    const kept = store.registrations.filter((row) => !(row.deviceId === deviceId && row.token === params.token));
    const liveActivities = keepActivities(store.liveActivities, { token: params.token, ofDevice: deviceId }); // secret-scan-ok: the caller's value passed on, no literal
    if (kept.length === store.registrations.length && liveActivities.length === store.liveActivities.length) {
      return false;
    }
    await persistPushStore({ registrations: kept, liveActivities }, params.baseDir);
    return true;
  });
}

/** Every removal path for a paired device owes the store this call. Returns how many phone tokens went. */
export async function removePushRegistrationsForDevices(
  deviceIds: Iterable<string>,
  baseDir?: string,
): Promise<number> {
  const gone = new Set([...deviceIds].map((id) => id.trim()).filter(Boolean));
  if (gone.size === 0) {
    return 0;
  }
  return await withLock(async () => {
    const store = await loadPushStore(baseDir);
    const kept = store.registrations.filter((row) => !gone.has(row.deviceId));
    const liveActivities = keepActivities(store.liveActivities, { deviceIds: gone });
    const removed = store.registrations.length - kept.length;
    if (removed > 0 || liveActivities.length !== store.liveActivities.length) {
      await persistPushStore({ registrations: kept, liveActivities }, baseDir);
    }
    return removed;
  });
}

/**
 * The provider said this token is gone (uninstalled, or replaced). Drops the
 * row that still holds exactly this token; a newer token the phone registered
 * while the send was in flight is a different row and stays.
 */
export async function prunePushToken(params: { token: string; kind: PushKind; baseDir?: string }): Promise<boolean> {
  return await withLock(async () => {
    const store = await loadPushStore(params.baseDir);
    const kept = store.registrations.filter((row) => !(row.token === params.token && row.kind === params.kind));
    if (kept.length === store.registrations.length) {
      return false;
    }
    await persistPushStore({ ...store, registrations: kept }, params.baseDir);
    return true;
  });
}

export async function listPushRegistrations(baseDir?: string): Promise<PushRegistration[]> {
  return await withLock(async () => await loadState(baseDir));
}
