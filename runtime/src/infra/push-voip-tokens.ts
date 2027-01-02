import path from "node:path";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { createAsyncLock, readJsonFile, resolvePairingPaths, writeJsonAtomic } from "./pairing-files.js";
import { isPushAppId, type PushAppId, type PushKind } from "./push-apps.js";

/**
 * The iPhones' PushKit VoIP tokens, for incoming calls (`push/incoming-call.ts`).
 *
 * A VoIP token is not the phone's own notification token: Apple delivers a
 * push to it only with `apns-push-type: voip` on the `<app id>.voip` topic,
 * and the app must report a call to CallKit for every one it gets. So it is
 * kept apart from `push-registrations.ts`, where a reply or a request is
 * never sent to it, in a file of its own beside it: the same directory,
 * atomic writes, mode 0600 and backup rule (a secret path,
 * `backup/pack-files.ts`).
 *
 * One preview choice per iPhone: registering either token sets `preview` on
 * the other too (`push.register`), and a ring reads both and needs both
 * (`push/incoming-call.ts`), so a stale `true` on one can never show a reason.
 *
 * The rules are the registrations' own: one VoIP token per device and app (a
 * new one replaces it), a token belongs to one device, and a row never
 * outlives its pairing (`removePushRegistrationsForDevices` calls
 * `removeVoipTokensForDevices`). An Android phone has none: it is rung through
 * its own FCM token.
 */

export type PushVoipToken = {
  deviceId: string;
  /** The person signed in on the device when it registered, or null when the instance could not tell. */
  userId: string | null;
  token: string;
  /** `apns` or `apns-sandbox`. */
  kind: Exclude<PushKind, "fcm">;
  appId: PushAppId;
  /** The person allows a call to say why it rings. The instance must allow it too. */
  preview: boolean;
  /**
   * The key the call's `chatRef` is a digest under, when the app asked for one (`callKey`) and so keeps it: the
   * phone's own registration's key, shared. Without one the row is rung only beside that registration.
   */
  refKey?: string;
  createdAtMs: number;
  updatedAtMs: number;
};

type VoipStateFile = { version: 1; tokens: PushVoipToken[] }; // secret-scan-ok: a type name, no value

const withLock = createAsyncLock();

const REF_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** How many rows hold a `refKey` as this process last read or wrote the file, for the phone channel's synchronous check. */
const knownCallKeyCounts = resolveGlobalMap<string, number>(Symbol.for("player-one.push.voip-call-key-counts"));

export function peekCallKeyCount(baseDir?: string): number | undefined {
  return knownCallKeyCounts.get(resolvePushVoipTokensPath(baseDir));
}

function noteCallKeys(rows: readonly PushVoipToken[], baseDir?: string): void {
  knownCallKeyCounts.set(resolvePushVoipTokensPath(baseDir), rows.filter((row) => row.refKey !== undefined).length);
}

export function resolvePushVoipTokensPath(baseDir?: string): string {
  return path.join(resolvePairingPaths(baseDir, "devices").dir, "push-voip-tokens.json");
}

function normalizeRow(entry: unknown): PushVoipToken | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const row = entry as Record<string, unknown>;
  const deviceId = typeof row.deviceId === "string" ? row.deviceId.trim() : "";
  const token = typeof row.token === "string" ? row.token : "";
  const kind = row.kind === "apns" || row.kind === "apns-sandbox" ? row.kind : null;
  if (!deviceId || !token || !kind || !isPushAppId(row.appId)) {
    return null;
  }
  const refKey = typeof row.refKey === "string" && REF_KEY_PATTERN.test(row.refKey) ? row.refKey : undefined;
  const ms = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0);
  return {
    deviceId,
    userId: typeof row.userId === "string" && row.userId.trim() ? row.userId.trim() : null,
    token,
    kind,
    appId: row.appId,
    preview: row.preview === true,
    ...(refKey ? { refKey } : {}),
    createdAtMs: ms(row.createdAtMs),
    updatedAtMs: ms(row.updatedAtMs),
  };
}

async function load(baseDir?: string): Promise<PushVoipToken[]> {
  const raw = await readJsonFile<VoipStateFile>(resolvePushVoipTokensPath(baseDir));
  const rows =
    raw && typeof raw === "object" && Array.isArray(raw.tokens)
      ? raw.tokens.flatMap((entry) => normalizeRow(entry) ?? [])
      : [];
  noteCallKeys(rows, baseDir);
  return rows;
}

async function persist(rows: PushVoipToken[], baseDir?: string): Promise<void> {
  const state: VoipStateFile = { version: 1, tokens: rows }; // secret-scan-ok: the rows, no value
  await writeJsonAtomic(resolvePushVoipTokensPath(baseDir), state, {
    mode: 0o600,
    ensureDirMode: 0o700,
    trailingNewline: true,
  });
  noteCallKeys(rows, baseDir);
}

/** Drop the rows `gone` names, writing only when something went. Only under the lock. */
async function dropWhere(gone: (row: PushVoipToken) => boolean, baseDir?: string): Promise<number> {
  const all = await load(baseDir);
  const kept = all.filter((row) => !gone(row));
  if (kept.length !== all.length) {
    await persist(kept, baseDir);
  }
  return all.length - kept.length;
}

export type RegisterVoipTokenParams = {
  deviceId: string;
  userId: string | null;
  /** Already checked by `checkPushToken`. */
  token: string;
  kind: Exclude<PushKind, "fcm">;
  appId: PushAppId;
  preview?: boolean;
  /** The app asked for a key (`callKey`): the one the caller worked out, under the push store's lock. */
  refKey?: string;
  now?: number;
  baseDir?: string;
};

/** Bind a VoIP token to a device. Safe to repeat; a new token for the same device and app replaces the old one. */
export async function registerVoipToken(params: RegisterVoipTokenParams): Promise<PushVoipToken> {
  const deviceId = params.deviceId.trim();
  if (!deviceId) {
    throw new Error("deviceId required");
  }
  const now = params.now ?? Date.now();
  return await withLock(async () => {
    const all = await load(params.baseDir);
    const sameSlot = (row: PushVoipToken) => row.deviceId === deviceId && row.appId === params.appId;
    const sameToken = (row: PushVoipToken) => row.token === params.token;
    const previous = all.find(sameSlot);
    const next: PushVoipToken = {
      deviceId,
      userId: params.userId,
      token: params.token, // secret-scan-ok: the caller's value passed on, no literal
      kind: params.kind,
      appId: params.appId,
      preview: params.preview === true,
      ...(params.refKey ? { refKey: params.refKey } : {}),
      createdAtMs: previous?.createdAtMs ?? now,
      updatedAtMs: now,
    };
    await persist([...all.filter((row) => !sameSlot(row) && !sameToken(row)), next], params.baseDir);
    return next;
  });
}

/**
 * Set the preview choice of a device's VoIP token for one app, as its own APNs
 * registration was just registered with (`push-registrations.ts`): an iPhone
 * has one preview choice, whichever of its two tokens said it last. True when
 * the row changed.
 */
export async function setVoipPreviewForDevice(params: {
  deviceId: string;
  appId: PushAppId;
  preview: boolean;
  baseDir?: string;
}): Promise<boolean> {
  const deviceId = params.deviceId.trim();
  return await withLock(async () => {
    const all = await load(params.baseDir);
    let changed = false;
    const next = all.map((row) => {
      if (row.deviceId !== deviceId || row.appId !== params.appId || row.preview === params.preview) {
        return row;
      }
      changed = true;
      return { ...row, preview: params.preview };
    });
    if (changed) {
      await persist(next, params.baseDir);
    }
    return changed;
  });
}

/** The key a device's VoIP row for one app holds, when the app asked for one (`callKey`). */
export async function voipRefKeyOf(params: {
  deviceId: string;
  appId: PushAppId;
  baseDir?: string;
}): Promise<string | undefined> {
  const deviceId = params.deviceId.trim();
  const rows = await listVoipTokens(params.baseDir);
  return rows.find((row) => row.deviceId === deviceId && row.appId === params.appId)?.refKey;
}

/** Drop one device's own VoIP token; false for a token the device does not hold. */
export async function unregisterVoipToken(params: {
  deviceId: string;
  token: string;
  baseDir?: string;
}): Promise<boolean> {
  const deviceId = params.deviceId.trim();
  return await withLock(
    async () => (await dropWhere((row) => row.deviceId === deviceId && row.token === params.token, params.baseDir)) > 0,
  );
}

/** Part of every removal path for a paired device (`removePushRegistrationsForDevices`). */
export async function removeVoipTokensForDevices(deviceIds: Iterable<string>, baseDir?: string): Promise<number> {
  const gone = new Set([...deviceIds].map((id) => id.trim()).filter(Boolean));
  if (gone.size === 0) {
    return 0;
  }
  return await withLock(async () => await dropWhere((row) => gone.has(row.deviceId), baseDir));
}

/**
 * A device whose person changed keeps only that person's VoIP tokens (`removePushRegistrationsOfOtherUsers`).
 */
export async function removeVoipTokensOfOtherUsers(params: {
  deviceId: string;
  userId: string;
  baseDir?: string;
}): Promise<number> {
  const deviceId = params.deviceId.trim();
  if (!deviceId) {
    return 0;
  }
  return await withLock(
    async () => await dropWhere((row) => row.deviceId === deviceId && row.userId !== params.userId, params.baseDir),
  );
}

/** Apple said this token is gone. */
export async function pruneVoipToken(params: { token: string; baseDir?: string }): Promise<boolean> {
  return await withLock(async () => (await dropWhere((row) => row.token === params.token, params.baseDir)) > 0);
}

export async function listVoipTokens(baseDir?: string): Promise<PushVoipToken[]> {
  return await withLock(async () => await load(baseDir));
}
