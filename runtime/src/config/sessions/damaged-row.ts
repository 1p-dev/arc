import { dbFindDamagedKeysIgnoringCase, dbKeepDamagedRow } from "./sessions-db.js";

/** Machine-readable code of `DamagedSessionRowError`, for callers that only see the error's shape. */
export const DAMAGED_SESSION_ROW_CODE = "chat_settings_damaged";

/** A write would have replaced a chat's stored row that is there but can't be parsed. */
export class DamagedSessionRowError extends Error {
  readonly code = DAMAGED_SESSION_ROW_CODE;

  constructor(readonly sessionKey: string) {
    super("this chat's stored settings are damaged");
    this.name = "DamagedSessionRowError";
  }
}

/** A chat's stored row could not be read, so nothing is written as if the chat had none. */
export class SessionRowUnreadableError extends Error {
  constructor(options?: ErrorOptions) {
    super("this chat's stored record could not be read, so nothing was changed", options);
    this.name = "SessionRowUnreadableError";
  }
}

function expandCandidateKeys(sessionKey: string, aliasKeys?: readonly string[]): string[] {
  const keys = new Set<string>();
  const trimmed = sessionKey.trim();
  if (trimmed) {
    keys.add(trimmed);
    if (trimmed.toLowerCase() === "agent:main:main") {
      keys.add("main");
    }
  }
  for (const alias of aliasKeys ?? []) {
    const candidate = alias.trim();
    if (candidate) {
      keys.add(candidate);
    }
  }
  return [...keys];
}

/** Stored keys (case-insensitive) matching any candidate whose row is present but unparseable. */
export function findDamagedRowKeys(storePath: string, sessionKeys: readonly string[]): string[] {
  const result = dbFindDamagedKeysIgnoringCase(storePath, sessionKeys);
  return result.state === "ok" ? result.keys : [];
}

/** Is any row matching this key (or one of its aliases, ignoring case) present but unparseable? */
export function isRowDamaged(storePath: string, sessionKey: string, aliasKeys?: readonly string[]): boolean {
  return findDamagedRowKeys(storePath, expandCandidateKeys(sessionKey, aliasKeys)).length > 0;
}

/**
 * Throws when a row matching this key (or one of its aliases, ignoring case) is damaged. Ordinary reads answer such a
 * row as absent, and a write that creates a fresh one would drop the account pool, model, and conversation the chat had.
 * A store that can't be read is not a damaged row and passes: only the row itself is judged here.
 */
export function assertRowNotDamaged(storePath: string, sessionKey: string, aliasKeys?: readonly string[]): void {
  if (isRowDamaged(storePath, sessionKey, aliasKeys)) {
    throw new DamagedSessionRowError(sessionKey);
  }
}

/** Copy every damaged row matching this key (or its aliases, ignoring case) aside. Throws when any copy can't be made. */
export function keepRowIfDamaged(storePath: string, sessionKey: string, aliasKeys?: readonly string[]): string[] {
  const damagedKeys = findDamagedRowKeys(storePath, expandCandidateKeys(sessionKey, aliasKeys));
  for (const damagedKey of damagedKeys) {
    dbKeepDamagedRow(storePath, damagedKey);
  }
  return damagedKeys;
}
