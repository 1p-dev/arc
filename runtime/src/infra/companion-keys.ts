import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { getPairedDevice } from "./device-pairing.js";
import { createAsyncLock, readJsonFile, resolvePairingPaths, writeJsonAtomic } from "./pairing-files.js";

/**
 * Renewal keys for a signed-in desktop companion (Sidekick).
 *
 * A companion signs in once, through the browser, and the exchange that ends
 * that sign-in hands back two single-use bootstrap tokens: one it spends on its
 * own gateway connect, one it seeds the first chat window with. Both expire ten
 * minutes after they are minted, and an auth session token belongs to one
 * browser device and expires within the day, so a chat window opened a week
 * later -- or a web view whose storage was cleared -- had nothing left that
 * could mint a replacement and fell back to the login form. A gateway restart
 * was on that list too, until `auth-sessions.ts` made sessions outlive the
 * process.
 *
 * The renewal key is the standing authority that closes that hole. It is
 * persisted beside the bootstrap tokens rather than held in memory, bound to
 * the device pairing the sign-in created, and lives until the person signs out
 * of the companion or the device is removed. Possession of it buys one thing:
 * a fresh bootstrap token for the user it belongs to.
 *
 * Only the SHA-256 digest of a key is ever written to disk, the way scoped API
 * keys are stored (`gateway/api-keys-store.ts`), so the file is worth nothing
 * to whoever reads it.
 */

export const COMPANION_KEY_PREFIX = "crk_";
export const COMPANION_KEY_BYTES = 32;

/**
 * How long a key may renew a device that is not paired: a day.
 *
 * The exchange mints a key for any device id the caller names, before that
 * device has connected, so a key for an id nobody ever pairs would otherwise
 * mint operator bootstrap tokens for ever, invisibly. A key is therefore good
 * for an unpaired device only for a day after it was made, and after that the
 * pairing must exist.
 *
 * It is a day, not the ten minutes of the bootstrap token that pairs the
 * device, because someone who signed in and came back later that day has done
 * nothing wrong: the browser extension mints a fresh node bootstrap from its
 * key for a connection that signed in and never paired, and sending that person
 * to sign in again helps no one. An invented key dies within the day. Removing
 * a pairing has always revoked its keys, so a paired device's key is
 * unaffected.
 */
export const COMPANION_KEY_UNPAIRED_GRACE_MS = 24 * 60 * 60 * 1000;

export type CompanionKeyRecord = {
  userId: string;
  deviceId: string;
  createdAtMs: number;
  lastUsedAtMs: number;
  /**
   * The bootstrap tokens this key mints pair its own device and no other. Set
   * for a phone signed in from a QR code, which connects as one device
   * identity; a desktop companion seeds chat windows that pair as devices of
   * their own, so its keys stay unbound.
   */
  deviceBound?: true;
};

/** Digest of the key -> what it names. The key itself is never a value here. */
type CompanionKeyStateFile = Record<string, CompanionKeyRecord>;

const withLock = createAsyncLock();

function resolveCompanionKeysPath(baseDir?: string): string {
  return path.join(resolvePairingPaths(baseDir, "devices").dir, "companion-keys.json");
}

/** base64url of the SHA-256 digest: the only form of a key that reaches disk. */
function hashCompanionKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("base64url");
}

function normalizeKey(key: string | null | undefined): string | null {
  if (typeof key !== "string") {
    return null;
  }
  const trimmed = key.trim();
  return trimmed.startsWith(COMPANION_KEY_PREFIX) && trimmed.length > COMPANION_KEY_PREFIX.length ? trimmed : null;
}

function normalizeDeviceId(deviceId: string | null | undefined): string | null {
  if (typeof deviceId !== "string") {
    return null;
  }
  const trimmed = deviceId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeRecord(entry: unknown): CompanionKeyRecord | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const record = entry as Partial<CompanionKeyRecord>;
  if (typeof record.userId !== "string" || record.userId.length === 0) {
    return null;
  }
  const deviceId = normalizeDeviceId(record.deviceId);
  if (!deviceId) {
    return null;
  }
  const createdAtMs = typeof record.createdAtMs === "number" ? record.createdAtMs : 0;
  return {
    userId: record.userId,
    deviceId,
    createdAtMs,
    lastUsedAtMs: typeof record.lastUsedAtMs === "number" ? record.lastUsedAtMs : createdAtMs,
    ...(record.deviceBound === true ? { deviceBound: true as const } : {}),
  };
}

async function loadState(baseDir?: string): Promise<CompanionKeyStateFile> {
  const raw = (await readJsonFile<CompanionKeyStateFile>(resolveCompanionKeysPath(baseDir))) ?? {};
  const state: CompanionKeyStateFile = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return state;
  }
  for (const [digest, entry] of Object.entries(raw)) {
    const record = normalizeRecord(entry);
    if (record) {
      state[digest] = record;
    }
  }
  return state;
}

async function persistState(state: CompanionKeyStateFile, baseDir?: string): Promise<void> {
  await writeJsonAtomic(resolveCompanionKeysPath(baseDir), state);
}

/**
 * Mint the renewal key for one companion, replacing whatever that device held.
 *
 * One live key per device, and the replacement drops every record naming the
 * device rather than only the one naming this user: a computer that signs in
 * again, as the same person or another one, must not leave the previous
 * sign-in holding renewal authority over it.
 */
export async function issueCompanionKey(params: {
  userId: string;
  deviceId: string;
  /** Bind the bootstrap tokens the key mints to this device (`CompanionKeyRecord.deviceBound`). */
  deviceBound?: boolean;
  baseDir?: string;
  now?: () => number;
}): Promise<string> {
  const now = params.now ?? Date.now;
  const deviceId = normalizeDeviceId(params.deviceId);
  if (!deviceId) {
    throw new Error("Cannot issue a companion key without a device id");
  }
  if (typeof params.userId !== "string" || params.userId.trim().length === 0) {
    throw new Error("Cannot issue a companion key without a user id");
  }
  return await withLock(async () => {
    const state = await loadState(params.baseDir);
    for (const [digest, record] of Object.entries(state)) {
      if (record.deviceId === deviceId) {
        delete state[digest];
      }
    }
    const key = `${COMPANION_KEY_PREFIX}${randomBytes(COMPANION_KEY_BYTES).toString("base64url")}`; // secret-scan-ok: generated renewal key
    const issuedAtMs = now();
    state[hashCompanionKey(key)] = {
      userId: params.userId.trim(),
      deviceId,
      createdAtMs: issuedAtMs,
      lastUsedAtMs: issuedAtMs,
      ...(params.deviceBound ? { deviceBound: true as const } : {}),
    };
    await persistState(state, params.baseDir);
    return key;
  });
}

/** May this key renew its device now? A paired device always; an unpaired one only while the key is new. */
async function renewsDevice(record: CompanionKeyRecord, baseDir: string | undefined, nowMs: number): Promise<boolean> {
  if (nowMs - record.createdAtMs < COMPANION_KEY_UNPAIRED_GRACE_MS) {
    return true;
  }
  return (await getPairedDevice(record.deviceId, baseDir)) !== null;
}

/**
 * Who a renewal key belongs to, or null.
 *
 * A key for a device that is not paired and is older than
 * `COMPANION_KEY_UNPAIRED_GRACE_MS` answers null like an unknown key, and is
 * not stamped.
 *
 * A hit stamps `lastUsedAtMs`, so an operator looking at the store can tell a
 * companion that is still in use from one that was reinstalled months ago.
 */
export async function lookupCompanionKey(
  key: string,
  baseDir?: string,
  now: () => number = Date.now,
): Promise<{ userId: string; deviceId: string; deviceBound?: true } | null> {
  const normalized = normalizeKey(key);
  if (!normalized) {
    return null;
  }
  return await withLock(async () => {
    const state = await loadState(baseDir);
    const digest = hashCompanionKey(normalized);
    const record = state[digest];
    const nowMs = now();
    if (!record || !(await renewsDevice(record, baseDir, nowMs))) {
      return null;
    }
    state[digest] = { ...record, lastUsedAtMs: nowMs };
    await persistState(state, baseDir);
    return {
      userId: record.userId,
      deviceId: record.deviceId,
      ...(record.deviceBound ? { deviceBound: true as const } : {}),
    };
  });
}

/**
 * The person who signed a device in, by the renewal key it holds, or null.
 *
 * A companion that signed in through `/connect-device` has no browser session
 * to name its user by: its key record is the one place that says who approved
 * it. Read-only, and nothing is stamped: asking who a device belongs to is not
 * a use of the key.
 */
export async function companionKeyUserIdForDevice(deviceId: string, baseDir?: string): Promise<string | null> {
  const normalized = normalizeDeviceId(deviceId);
  if (!normalized) {
    return null;
  }
  return await withLock(async () => {
    const records = Object.values(await loadState(baseDir)).filter((record) => record.deviceId === normalized);
    // One live key per device; should an older file hold two, the newest sign-in is the person there now.
    const newest = records.toSorted((a, b) => b.createdAtMs - a.createdAtMs)[0];
    return newest?.userId ?? null;
  });
}

/** Drop one key. True when it existed; a key nobody holds is not an error. */
export async function revokeCompanionKey(key: string, baseDir?: string): Promise<boolean> {
  const normalized = normalizeKey(key);
  if (!normalized) {
    return false;
  }
  return await withLock(async () => {
    const state = await loadState(baseDir);
    const digest = hashCompanionKey(normalized);
    if (!state[digest]) {
      return false;
    }
    delete state[digest];
    await persistState(state, baseDir);
    return true;
  });
}

/**
 * Drop every key a device holds, and say how many went.
 *
 * This is the call every removal path owes the store: a device that has been
 * unpaired, revoked or forgotten must not keep the authority to mint itself a
 * new connection.
 */
export async function revokeCompanionKeysForDevice(deviceId: string, baseDir?: string): Promise<number> {
  const normalized = normalizeDeviceId(deviceId);
  if (!normalized) {
    return 0;
  }
  return await withLock(async () => {
    const state = await loadState(baseDir);
    let removed = 0;
    for (const [digest, record] of Object.entries(state)) {
      if (record.deviceId === normalized) {
        delete state[digest];
        removed += 1;
      }
    }
    if (removed > 0) {
      await persistState(state, baseDir);
    }
    return removed;
  });
}

/**
 * Drop the renewal keys one person signed in for, on every device but `keepDeviceId`, and name the devices that held
 * them.
 */
export async function revokeCompanionKeysForUser(params: {
  userId: string;
  keepDeviceId?: string | null;
  baseDir?: string;
}): Promise<string[]> {
  return await withLock(async () => {
    const state = await loadState(params.baseDir);
    const deviceIds = new Set<string>();
    for (const [digest, record] of Object.entries(state)) {
      if (record.userId === params.userId && record.deviceId !== params.keepDeviceId) {
        delete state[digest];
        deviceIds.add(record.deviceId);
      }
    }
    if (deviceIds.size > 0) {
      await persistState(state, params.baseDir);
    }
    return [...deviceIds];
  });
}
