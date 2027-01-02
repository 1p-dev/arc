import { randomBytes } from "node:crypto";
import path from "node:path";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { createAsyncLock, readJsonFile, resolvePairingPaths, writeJsonAtomic } from "./pairing-files.js";
import { clearApnsRegistration } from "./push-apns.js";
import { isPushAppId, isPushKind, type PushAppId, type PushKind } from "./push-apps.js";
import {
  type PushVoipToken,
  registerVoipToken,
  type RegisterVoipTokenParams,
  removeVoipTokensForDevices,
  removeVoipTokensOfOtherUsers,
  voipRefKeyOf,
} from "./push-voip-tokens.js";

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
 *
 * Each row also holds a `refKey`, 32 random bytes the phone is handed when it
 * registers: a notification names its chat by a digest under that key
 * (`push/notification.ts`, `pushChatRef`), never by the session key. It is kept
 * while the row is (a new token for the same slot keeps it, so the phone's
 * matches stay good), and a row stored before it existed is given one on read.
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
  /** The key a notification's `chatRef` is a digest under: 32 random bytes, base64url. The phone's, and nobody else's. */
  refKey: string;
  /**
   * The phone's device on the platform (the `device_id` of its platform
   * token), as the phone said when it registered. A relayed send names it so
   * the platform's relay can refuse a device it ended. Absent for a phone
   * paired on the instance itself.
   */
  platformDeviceId?: string;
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
/** The platform relay's limit on the `deviceId` it is sent. */
export const MAX_PLATFORM_DEVICE_ID_CHARS = 128;
const REF_KEY_BYTES = 32;
const REF_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function newRefKey(): string {
  return randomBytes(REF_KEY_BYTES).toString("base64url");
}

export function storedRefKey(entry: unknown): string | undefined {
  const value = entry && typeof entry === "object" ? (entry as { refKey?: unknown }).refKey : undefined;
  return typeof value === "string" && REF_KEY_PATTERN.test(value) ? value : undefined;
}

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

/**
 * Who a run's status could reach, as the file stood when this process last
 * read or wrote it: the Android phones (FCM tokens), the iPhones' push-to-start
 * tokens, and the chats an activity token is held for. `run-push.ts` reads it
 * on every run event without touching the disk, so an instance with no phone
 * for a chat does no work for that chat's runs. Kept beside `knownCounts`, by
 * the same reads and writes.
 */
export type RunPushTargets = {
  fcm: number;
  /** Every Live Activity token: the push-to-start ones and the activities' own. */
  liveActivities: number;
  pushToStart: number;
  /** The chats (session keys) with an activity token. */
  chats: ReadonlySet<string>;
};

const knownRunTargets = resolveGlobalMap<string, RunPushTargets>(Symbol.for("player-one.push.run-targets"));

/** The run status's possible receivers as last read or written, or undefined before this process has looked. */
export function peekRunPushTargets(baseDir?: string): RunPushTargets | undefined {
  return knownRunTargets.get(resolvePushRegistrationsPath(baseDir));
}

/** How many Live Activity tokens the file held when last read or written, or undefined before this process has looked. */
export function peekLiveActivityCount(baseDir?: string): number | undefined {
  return peekRunPushTargets(baseDir)?.liveActivities;
}

function noteCounts(filePath: string, store: PushStoreState): void {
  knownCounts.set(filePath, store.registrations.length);
  let pushToStart = 0;
  const chats = new Set<string>();
  for (const row of store.liveActivities) {
    const chatId = row && typeof row === "object" ? (row as { chatId?: unknown }).chatId : undefined;
    if (typeof chatId === "string" && chatId) {
      chats.add(chatId);
    } else {
      pushToStart += 1;
    }
  }
  knownRunTargets.set(filePath, {
    fcm: store.registrations.filter((row) => row.kind === "fcm").length,
    liveActivities: store.liveActivities.length,
    pushToStart,
    chats,
  });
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

/** A platform device id as the relay takes it: printable, no spaces, at most 128 characters; anything else is none. */
export function platformDeviceIdOf(value: unknown): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 && trimmed.length <= MAX_PLATFORM_DEVICE_ID_CHARS && /^[\x21-\x7e]+$/.test(trimmed)
    ? trimmed
    : undefined;
}

function finiteMs(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
}

/** A stored row as this build reads it, or null for one it cannot use. A row with no usable `refKey` is given one. */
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
  const platformDeviceId = platformDeviceIdOf(record.platformDeviceId);
  return {
    deviceId,
    userId: typeof record.userId === "string" && record.userId.trim() ? record.userId.trim() : null,
    token,
    kind: record.kind,
    appId: record.appId,
    ...(deviceName ? { deviceName } : {}),
    ...(locale ? { locale } : {}),
    preview: record.preview === true,
    refKey: storedRefKey(record) ?? newRefKey(),
    ...(platformDeviceId ? { platformDeviceId } : {}),
    createdAtMs: finiteMs(record.createdAtMs),
    updatedAtMs: finiteMs(record.updatedAtMs),
  };
}

/** Both lists. Only under `withPushStoreLock`. */
export async function loadPushStore(baseDir?: string): Promise<PushStoreState> {
  const filePath = resolvePushRegistrationsPath(baseDir);
  const raw = await readJsonFile<PushRegistrationStateFile>(filePath);
  const holder = raw && typeof raw === "object" ? raw : undefined;
  const stored = Array.isArray(holder?.registrations) ? holder.registrations : [];
  const registrations = stored.flatMap((entry) => normalizeRecord(entry) ?? []);
  const liveActivities = Array.isArray(holder?.liveActivities) ? holder.liveActivities : [];
  // A row stored before `refKey` was given one just now: keep it, or the next read would make another.
  if (registrations.length > 0 && !stored.every((entry) => storedRefKey(entry) !== undefined)) {
    await persistPushStore({ registrations, liveActivities }, baseDir);
  }
  noteCounts(filePath, { registrations, liveActivities });
  return { registrations, liveActivities };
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
  noteCounts(filePath, store);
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

/**
 * The `refKey` a Live Activity row of this device, kind and app already holds:
 * a phone that registered an activity before its own token gets the same key,
 * so one phone matches every `chatRef` it is sent with one key.
 */
function activityRefKey(rows: unknown[], deviceId: string, kind: PushKind, appId: PushAppId): string | undefined {
  for (const row of rows) {
    const record = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
    if (record.deviceId === deviceId && record.kind === kind && record.appId === appId) {
      const key = storedRefKey(record);
      if (key) {
        return key;
      }
    }
  }
  return undefined;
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
  /** The phone's platform device id, when it signed in through the platform. */
  platformDeviceId?: string;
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
    const platformDeviceId = platformDeviceIdOf(params.platformDeviceId);
    const next: PushRegistration = {
      deviceId,
      userId: params.userId,
      token: params.token, // secret-scan-ok: the caller's value passed on, no literal
      kind: params.kind,
      appId: params.appId,
      ...(deviceName ? { deviceName } : {}),
      ...(locale ? { locale } : {}),
      preview: params.preview === true,
      refKey:
        all.find(sameSlot)?.refKey ??
        activityRefKey(store.liveActivities, deviceId, params.kind, params.appId) ??
        (params.kind === "fcm"
          ? undefined
          : await voipRefKeyOf({ deviceId, appId: params.appId, baseDir: params.baseDir })) ??
        newRefKey(),
      ...(platformDeviceId ? { platformDeviceId } : {}),
      createdAtMs: previous?.createdAtMs ?? now,
      updatedAtMs: now,
    };
    const kept = all.filter((row) => !sameSlot(row) && !sameToken(row));
    await persistPushStore({ ...store, registrations: [...kept, next] }, params.baseDir);
    return next;
  });
}

/**
 * Bind a VoIP token whose app asked for a key (`callKey`) and keeps it. The key is the phone's one key, worked out
 * under this file's lock and then written to the VoIP file: the phone's own registration's, else an activity's, else
 * the VoIP row's own, else a new one. Always this file's lock first, then the VoIP file's; a registration of the
 * phone's own token at the same moment reads the same key, whichever of the two comes first.
 */
export async function registerVoipTokenWithRefKey(params: RegisterVoipTokenParams): Promise<PushVoipToken> {
  const deviceId = params.deviceId.trim();
  return await withLock(async () => {
    const store = await loadPushStore(params.baseDir);
    const own = store.registrations.find(
      (row) => row.deviceId === deviceId && row.appId === params.appId && row.kind !== "fcm",
    );
    const refKey =
      own?.refKey ??
      activityRefKey(store.liveActivities, deviceId, params.kind, params.appId) ??
      (await voipRefKeyOf({ deviceId, appId: params.appId, baseDir: params.baseDir })) ??
      newRefKey();
    return await registerVoipToken({ ...params, refKey });
  });
}

/**
 * Set the preview choice of a device's own APNs registrations for one app, as
 * its VoIP token was just registered with (`push-voip-tokens.ts`): an iPhone
 * has one preview choice, whichever of its two tokens said it last. Returns
 * how many rows changed. An FCM row is never touched: an Android phone has no
 * VoIP token.
 */
export async function setApnsPreviewForDevice(params: {
  deviceId: string;
  appId: PushAppId;
  preview: boolean;
  baseDir?: string;
}): Promise<number> {
  const deviceId = params.deviceId.trim();
  return await withLock(async () => {
    const store = await loadPushStore(params.baseDir);
    let changed = 0;
    const next = store.registrations.map((row) => {
      if (row.deviceId !== deviceId || row.appId !== params.appId || row.kind === "fcm") {
        return row;
      }
      if (row.preview === params.preview) {
        return row;
      }
      changed += 1;
      return { ...row, preview: params.preview };
    });
    if (changed > 0) {
      await persistPushStore({ ...store, registrations: next }, params.baseDir);
    }
    return changed;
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

async function clearApnsRegistrationsForDevices(deviceIds: Iterable<string>, baseDir?: string): Promise<void> {
  const results = await Promise.allSettled(
    [...deviceIds].map(async (deviceId) => await clearApnsRegistration(deviceId, baseDir)),
  );
  for (const result of results) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
}

/**
 * Every removal path for a paired device owes the store this call. Returns how
 * many phone tokens went. Live Activities, VoIP tokens (`push-voip-tokens.ts`),
 * and APNs wake/push registrations (`push-apns.ts`) go with them.
 */
export async function removePushRegistrationsForDevices(
  deviceIds: Iterable<string>,
  baseDir?: string,
): Promise<number> {
  const gone = new Set([...deviceIds].map((id) => id.trim()).filter(Boolean));
  if (gone.size === 0) {
    return 0;
  }
  // All three stores, each whatever the others do: a failure on one must not leave another's tokens behind.
  const [voip, apns, own] = await Promise.allSettled([
    removeVoipTokensForDevices(gone, baseDir),
    clearApnsRegistrationsForDevices(gone, baseDir),
    withLock(async () => {
      const store = await loadPushStore(baseDir);
      const kept = store.registrations.filter((row) => !gone.has(row.deviceId));
      const liveActivities = keepActivities(store.liveActivities, { deviceIds: gone });
      const removed = store.registrations.length - kept.length;
      if (removed > 0 || liveActivities.length !== store.liveActivities.length) {
        await persistPushStore({ registrations: kept, liveActivities }, baseDir);
      }
      return removed;
    }),
  ]);
  if (own.status === "rejected") {
    throw own.reason;
  }
  if (voip.status === "rejected") {
    throw voip.reason;
  }
  if (apns.status === "rejected") {
    throw apns.reason;
  }
  return own.value;
}

/**
 * A device whose person changed keeps only that person's rows: the others were bound to another person's chats. A row
 * the new person registered while the change was being recorded stays. Returns how many rows went.
 */
export async function removePushRegistrationsOfOtherUsers(params: {
  deviceId: string;
  userId: string;
  baseDir?: string;
}): Promise<number> {
  const deviceId = params.deviceId.trim();
  const [voip, own] = await Promise.allSettled([
    removeVoipTokensOfOtherUsers(params),
    withLock(async () => {
      const store = await loadPushStore(params.baseDir);
      const kept = store.registrations.filter((row) => row.deviceId !== deviceId || row.userId === params.userId);
      const liveActivities = store.liveActivities.filter((row) => {
        const record = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
        return record.deviceId !== deviceId || record.userId === params.userId;
      });
      const removed = store.registrations.length - kept.length;
      if (removed > 0 || liveActivities.length !== store.liveActivities.length) {
        await persistPushStore({ registrations: kept, liveActivities }, params.baseDir);
      }
      return removed;
    }),
  ]);
  if (own.status === "rejected") {
    throw own.reason;
  }
  if (voip.status === "rejected") {
    throw voip.reason;
  }
  return own.value;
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
