import type { PushAppId, PushKind } from "./push-apps.js";
import {
  loadPushStore,
  newRefKey,
  persistPushStore,
  platformDeviceIdOf,
  type PushRegistration,
  storedRefKey,
  withPushStoreLock,
} from "./push-registrations.js";
import { voipRefKeyOf } from "./push-voip-tokens.js";

/**
 * The push tokens of the Sidekick iPhone app's Live Activities: the run
 * status on the lock screen and in the Dynamic Island.
 *
 * Two kinds of row, both bound to the paired device that registered them:
 *
 * - an activity's own token, for the chat whose run it shows (`chatId`): the
 *   instance updates and ends that activity while the app is not running. It
 *   goes once its run has ended and the end was sent, when the app takes it
 *   off, or after `LIVE_ACTIVITY_MAX_AGE_MS` (iOS ends an activity after
 *   eight hours and takes it off the lock screen four hours later);
 * - the device's push-to-start token (no `chatId`): the instance starts an
 *   activity for a run the phone did not start, and the started activity then
 *   hands the app a token of its own.
 *
 * The rows live in the phones' registration file (`push-registrations.ts`),
 * under its lock, so a device that goes takes its activities with it and a
 * `push.unregister` of either kind of token works the same way.
 *
 * A row holds the `refKey` of the phone's own APNs registration (same device,
 * kind and app), so a push to an activity names its chat by the same `chatRef`
 * a notification does (`push/notification.ts`, `pushChatRef`), never by the
 * session key, and the phone matches it with the key it already has. It holds
 * the phone's `platformDeviceId` too, so a relayed send names the device and
 * the platform's relay can refuse one it ended.
 */

export type LiveActivityKind = Extract<PushKind, "apns" | "apns-sandbox">;

export type LiveActivityRegistration = {
  deviceId: string;
  userId: string | null;
  token: string;
  kind: LiveActivityKind;
  appId: PushAppId;
  /** The chat whose run this activity shows (its session key); absent for the push-to-start token. */
  chatId?: string;
  /** The app's own name for the account, handed back in the attributes of an activity this instance starts. */
  accountId?: string;
  /** The person asked for message text in notifications. The instance must allow it too. */
  preview: boolean;
  /** The key a push's `chatRef` is a digest under: the phone's own registration's, or one of its own when it has none. */
  refKey: string;
  /** The phone's device on the platform, as its own registration or this one said; absent for a phone paired here. */
  platformDeviceId?: string;
  createdAtMs: number;
  updatedAtMs: number;
};

/** An activity's token is dropped after this long whatever happened. */
export const LIVE_ACTIVITY_MAX_AGE_MS = 12 * 60 * 60_000;
/** The most activities one device holds tokens for; the oldest goes first. */
export const LIVE_ACTIVITY_MAX_PER_DEVICE = 8;
const MAX_CHAT_ID_CHARS = 512;
const MAX_ACCOUNT_ID_CHARS = 128;

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : undefined;
}

function finiteMs(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
}

/** A stored row as this build reads it, or null for one it cannot use. */
function normalizeRow(entry: unknown): LiveActivityRegistration | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const row = entry as Record<string, unknown>;
  const deviceId = text(row.deviceId, 256);
  const token = typeof row.token === "string" ? row.token : "";
  if (
    !deviceId ||
    !token ||
    (row.kind !== "apns" && row.kind !== "apns-sandbox") ||
    row.appId !== "playerone.sidekick"
  ) {
    return null;
  }
  const chatId = text(row.chatId, MAX_CHAT_ID_CHARS);
  const accountId = text(row.accountId, MAX_ACCOUNT_ID_CHARS);
  const refKey = storedRefKey(row);
  if (!refKey) {
    // Stored before activities carried a key: no push to it could name its chat. The app registers again.
    return null;
  }
  const platformDeviceId = platformDeviceIdOf(row.platformDeviceId);
  return {
    deviceId,
    userId: typeof row.userId === "string" && row.userId.trim() ? row.userId.trim() : null,
    token,
    kind: row.kind,
    appId: row.appId,
    ...(chatId ? { chatId } : {}),
    ...(accountId ? { accountId } : {}),
    preview: row.preview === true,
    refKey,
    ...(platformDeviceId ? { platformDeviceId } : {}),
    createdAtMs: finiteMs(row.createdAtMs),
    updatedAtMs: finiteMs(row.updatedAtMs),
  };
}

/** The phone's own registration of this kind and app on the device, whose `refKey` its activities share. */
function phoneOf(
  registrations: readonly PushRegistration[],
  deviceId: string,
  kind: LiveActivityKind,
  appId: PushAppId,
): PushRegistration | undefined {
  return registrations.find((row) => row.deviceId === deviceId && row.kind === kind && row.appId === appId);
}

function isFresh(row: LiveActivityRegistration, now: number): boolean {
  return row.chatId === undefined || now - row.updatedAtMs < LIVE_ACTIVITY_MAX_AGE_MS;
}

async function loadRows(baseDir: string | undefined, now: number) {
  const store = await loadPushStore(baseDir);
  const rows = store.liveActivities.flatMap((entry) => normalizeRow(entry) ?? []);
  return { store, rows, fresh: rows.filter((row) => isFresh(row, now)) };
}

export type RegisterLiveActivityParams = Omit<
  LiveActivityRegistration,
  "createdAtMs" | "updatedAtMs" | "preview" | "refKey" | "platformDeviceId"
> & {
  preview?: boolean;
  /** The phone's platform device id, when the registration names one; else its own registration's. */
  platformDeviceId?: string;
  now?: number;
  baseDir?: string;
};

/**
 * Bind a Live Activity token to a device. Safe to repeat. A device holds one
 * push-to-start token per kind and one token per chat: a new one replaces it.
 */
export async function registerLiveActivityToken(params: RegisterLiveActivityParams): Promise<LiveActivityRegistration> {
  const deviceId = params.deviceId.trim();
  if (!deviceId) {
    throw new Error("deviceId required");
  }
  const now = params.now ?? Date.now();
  const chatId = text(params.chatId, MAX_CHAT_ID_CHARS);
  const accountId = text(params.accountId, MAX_ACCOUNT_ID_CHARS);
  return await withPushStoreLock(async () => {
    const { store, fresh } = await loadRows(params.baseDir, now);
    const sameSlot = (row: LiveActivityRegistration) =>
      row.deviceId === deviceId &&
      row.appId === params.appId &&
      (chatId === undefined ? row.chatId === undefined && row.kind === params.kind : row.chatId === chatId);
    const previous = fresh.find((row) => sameSlot(row) && row.token === params.token);
    const phone = phoneOf(store.registrations, deviceId, params.kind, params.appId);
    const refKey =
      phone?.refKey ??
      fresh.find((row) => row.deviceId === deviceId && row.kind === params.kind && row.appId === params.appId)
        ?.refKey ??
      (await voipRefKeyOf({ deviceId, appId: params.appId, baseDir: params.baseDir })) ??
      newRefKey();
    const platformDeviceId = platformDeviceIdOf(params.platformDeviceId) ?? phone?.platformDeviceId;
    const next: LiveActivityRegistration = {
      deviceId,
      userId: params.userId,
      token: params.token, // secret-scan-ok: the caller's value passed on, no literal
      kind: params.kind,
      appId: params.appId,
      ...(chatId ? { chatId } : {}),
      ...(accountId ? { accountId } : {}),
      preview: params.preview === true,
      refKey,
      ...(platformDeviceId ? { platformDeviceId } : {}),
      createdAtMs: previous?.createdAtMs ?? now,
      updatedAtMs: now,
    };
    let kept = fresh.filter((row) => !sameSlot(row) && row.token !== params.token);
    if (chatId) {
      const own = kept.filter((row) => row.deviceId === deviceId && row.chatId !== undefined);
      const over = own.length + 1 - LIVE_ACTIVITY_MAX_PER_DEVICE;
      if (over > 0) {
        const oldest = new Set(own.toSorted((a, b) => a.updatedAtMs - b.updatedAtMs).slice(0, over));
        kept = kept.filter((row) => !oldest.has(row));
      }
    }
    await persistPushStore({ ...store, liveActivities: [...kept, next] }, params.baseDir);
    return next;
  });
}

/** Every row still in date. */
export async function listLiveActivityRegistrations(params: { now?: number; baseDir?: string } = {}) {
  const now = params.now ?? Date.now();
  return await withPushStoreLock(async () => (await loadRows(params.baseDir, now)).fresh);
}

/**
 * Drop activity tokens: those of a chat whose run ended and whose end was
 * sent, or one Apple called gone. Returns how many went.
 */
export async function removeLiveActivityTokens(params: {
  match: (row: LiveActivityRegistration) => boolean;
  now?: number;
  baseDir?: string;
}): Promise<number> {
  const now = params.now ?? Date.now();
  return await withPushStoreLock(async () => {
    const { store, fresh } = await loadRows(params.baseDir, now);
    const kept = fresh.filter((row) => !params.match(row));
    if (kept.length === store.liveActivities.length) {
      return 0;
    }
    await persistPushStore({ ...store, liveActivities: kept }, params.baseDir);
    return fresh.length - kept.length;
  });
}
