/**
 * The last use of a limit reset on each account, in `player_one_meta`: open until the provider gives a clear answer.
 *
 * A use can't be undone, and a lost answer can't be told from a use that never happened. So the attempt is claimed here
 * before the provider is called, and while it is open, a restart included, the provider's account takes a repeat of
 * that same attempt and no other, which the provider counts once. One sign-in can be in Arc twice, directly and behind
 * a router, so the claim looks at the provider's own account and not only at Arc's.
 */

import type {
  ProviderLimitResets,
  ProviderLimitResetUnconfirmed,
  ProviderUsageSnapshot,
} from "../../infra/provider-usage.types.js";
import { getPlayerOneDb, runPlayerOneDbWrite } from "../../player-one-db/database.js";

/** How long the same attempt may be repeated. After it, only a later reading says whether the reset was used. */
export const LIMIT_RESET_RETRY_MS = 10 * 60 * 1000;

/** An account's open attempt, and apart from it its last use: a later attempt that uses nothing must not erase that. */
const OPEN_PREFIX = "limit-reset-attempt:";
const USED_PREFIX = "limit-reset-used:";

export type LimitResetAttemptRecord = {
  provider: string;
  profileId: string;
  /** The provider's own account, when known: the same for every way Arc reaches it. */
  accountKey?: string;
  resetId: string;
  attemptId: string;
  /** When it was first sent (epoch ms). */
  at: number;
  /** How many uses the reset had left then. */
  left: number;
  /** When the provider said this attempt used the reset. Absent while its outcome isn't known. */
  usedAt?: number;
};

export type LimitResetClaimRefusal =
  | "unconfirmed_attempt"
  | "too_late"
  /** The account's resets haven't been read since one was used on it. */
  | "reading_too_old"
  /** A reset was used on the account since `notUsedSince`. */
  | "used_since"
  /** Not a repeat, and the reset isn't one Arc can use now. */
  | "not_listed";

export type LimitResetClaim =
  | { ok: true; attempt: LimitResetAttemptRecord; repeat: boolean; alreadyUsed: boolean }
  | { ok: false; error: LimitResetClaimRefusal };

function parseRecord(value: unknown): LimitResetAttemptRecord | undefined {
  let raw: Partial<LimitResetAttemptRecord> | null;
  try {
    raw = typeof value === "string" ? (JSON.parse(value) as Partial<LimitResetAttemptRecord> | null) : null;
  } catch {
    return undefined;
  }
  const texts = [raw?.provider, raw?.profileId, raw?.resetId, raw?.attemptId];
  return raw && texts.every((text) => typeof text === "string") && Number.isFinite(raw.at) && Number.isFinite(raw.left)
    ? (raw as LimitResetAttemptRecord)
    : undefined;
}

function readRecords(): LimitResetAttemptRecord[] {
  const byPrefix = getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key >= ? AND key < ?");
  const rows = [OPEN_PREFIX, USED_PREFIX].flatMap(
    (prefix) => byPrefix.all(prefix, `${prefix}\u{10FFFF}`) as Array<{ value?: unknown }>,
  );
  return rows.map((row) => parseRecord(row.value)).filter((record) => record !== undefined);
}

function writeRecord(record: LimitResetAttemptRecord): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(`${isOpen(record) ? OPEN_PREFIX : USED_PREFIX}${record.profileId}`, JSON.stringify(record));
}

function forgetOpen(attempt: LimitResetAttemptRecord): void {
  getPlayerOneDb()
    .prepare("DELETE FROM player_one_meta WHERE key = ? AND json_extract(value, '$.attemptId') = ?")
    .run(`${OPEN_PREFIX}${attempt.profileId}`, attempt.attemptId);
}

/** Keep the attempt as the account's last use. */
function recordUse(attempt: LimitResetAttemptRecord, usedAt: number): void {
  writeRecord({ ...attempt, usedAt });
  forgetOpen(attempt);
}

const isOpen = (record: LimitResetAttemptRecord) => record.usedAt === undefined;
const retryUntil = (record: LimitResetAttemptRecord) => record.at + LIMIT_RESET_RETRY_MS;

/** One account of the provider's. Where either isn't known, the same reset at the same provider counts as one. */
function sameAccount(a: LimitResetAttemptRecord, b: LimitResetAttemptRecord): boolean {
  if (a.profileId === b.profileId) {
    return true;
  }
  return a.accountKey && b.accountKey
    ? a.accountKey === b.accountKey
    : a.provider === b.provider && a.resetId === b.resetId;
}

/** Whether a reading made after the attempt shows that reset gone. A reading without any resets doesn't say. */
function readingShowsItUsed(limitResets: ProviderLimitResets | undefined, attempt: LimitResetAttemptRecord): boolean {
  if (!limitResets || limitResets.readAt <= attempt.at) {
    return false;
  }
  const listed = limitResets.resets.find((reset) => reset.id === attempt.resetId);
  if (listed) {
    return listed.left < attempt.left;
  }
  // A count with fewer resets listed doesn't say which one is missing.
  return limitResets.resets.reduce((sum, reset) => sum + reset.left, 0) >= limitResets.count;
}

function refusalFrom(
  other: LimitResetAttemptRecord,
  opts: { limitResets: ProviderLimitResets | undefined; now: number; notUsedSince?: number },
): LimitResetClaimRefusal | undefined {
  const readAt = opts.limitResets?.readAt ?? 0;
  if (other.usedAt !== undefined) {
    if (opts.notUsedSince !== undefined && other.usedAt >= opts.notUsedSince) {
      return "used_since";
    }
    return readAt > other.usedAt ? undefined : "reading_too_old";
  }
  if (readingShowsItUsed(opts.limitResets, other)) {
    return opts.notUsedSince !== undefined && other.at >= opts.notUsedSince ? "used_since" : undefined;
  }
  return opts.now >= retryUntil(other) && readAt > retryUntil(other) ? undefined : "unconfirmed_attempt";
}

/**
 * Take the account for this attempt, or say why not. The look and the write are one step, so of two attempts on one
 * account only one is ever claimed. `notUsedSince` refuses when a reset was used on the account after that time.
 */
export async function claimLimitResetAttempt(
  wanted: LimitResetAttemptRecord,
  opts: { limitResets: ProviderLimitResets | undefined; isUsable: boolean; now: number; notUsedSince?: number },
): Promise<LimitResetClaim> {
  return await runPlayerOneDbWrite((): LimitResetClaim => {
    const records = readRecords();
    const same = records.find((record) => record.attemptId === wanted.attemptId);
    if (same) {
      if (same.profileId !== wanted.profileId || same.resetId !== wanted.resetId) {
        return { ok: false, error: "unconfirmed_attempt" };
      }
      return isOpen(same) && opts.now >= retryUntil(same)
        ? { ok: false, error: "too_late" }
        : { ok: true, attempt: same, repeat: true, alreadyUsed: !isOpen(same) };
    }
    const others = records.filter((record) => sameAccount(record, wanted));
    for (const other of others) {
      const error = refusalFrom(other, opts);
      if (error) {
        return { ok: false, error };
      }
    }
    if (!opts.isUsable) {
      return { ok: false, error: "not_listed" };
    }
    // Never confirmed, but gone in a later reading: it was used, and this attempt takes its place.
    for (const other of others.filter((record) => isOpen(record) && readingShowsItUsed(opts.limitResets, record))) {
      recordUse(other, other.at);
    }
    writeRecord(wanted);
    return { ok: true, attempt: wanted, repeat: false, alreadyUsed: false };
  });
}

/** The provider gave a clear answer: keep when it was used, or forget an attempt that used nothing. */
export async function settleLimitResetAttempt(
  attempt: LimitResetAttemptRecord,
  usedAt: number | undefined,
): Promise<void> {
  await runPlayerOneDbWrite(() => {
    if (usedAt === undefined) {
      forgetOpen(attempt);
    } else {
      recordUse(attempt, usedAt);
    }
  });
}

/** Every account's attempt that may still be repeated, by profile id. */
export function readOpenLimitResetAttempts(now: number): ReadonlyMap<string, LimitResetAttemptRecord> {
  const open = readRecords().filter((record) => isOpen(record) && now < retryUntil(record));
  return new Map(open.map((record) => [record.profileId, record]));
}

/** The snapshot with the account's unconfirmed use on it, so the page still offers the repeat after a reload. */
export function withUnconfirmedLimitReset<T extends ProviderUsageSnapshot>(
  snapshot: T,
  attempt: LimitResetAttemptRecord | undefined,
  now: number,
): T {
  if (!attempt || now >= retryUntil(attempt) || readingShowsItUsed(snapshot.limitResets, attempt)) {
    return snapshot;
  }
  const unconfirmed: ProviderLimitResetUnconfirmed = {
    resetId: attempt.resetId,
    attemptId: attempt.attemptId,
    retryUntil: retryUntil(attempt),
  };
  const held = snapshot.limitResets ?? { count: 0, use: "arc" as const, resets: [], readAt: attempt.at };
  return { ...snapshot, limitResets: { ...held, unconfirmed } };
}
