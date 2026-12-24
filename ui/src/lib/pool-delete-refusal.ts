/**
 * Leaf types and wire reader for `pools.delete` `pool_in_use` refusals.
 *
 * Kept free of `@/gateway/*` imports so display components and `lib/` helpers
 * can share the exact refusal shape without pulling in the gateway client.
 */

export const POOL_DELETE_REFUSAL_USER_KINDS = [
  "project",
  "agent",
  "harness",
  "session",
  "apiKey",
  "account",
] as const;

export type KnownPoolDeleteRefusalUserKind = (typeof POOL_DELETE_REFUSAL_USER_KINDS)[number];

/** Known kinds plus any future kind sent by a newer runtime. */
export type PoolDeleteRefusalUserKind = KnownPoolDeleteRefusalUserKind | (string & {});

const HARNESS_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isValidHarnessName(value: string): boolean {
  return HARNESS_NAME_PATTERN.test(value);
}

export type PoolDeleteRefusalUser = {
  kind: PoolDeleteRefusalUserKind;
  id: string;
  name: string;
};

export type PoolDeleteRefusal = {
  ok: false;
  code: "pool_in_use";
  poolId: string;
  poolName: string;
  users: readonly PoolDeleteRefusalUser[];
  message: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPoolDeleteRefusalUserKind(value: unknown): value is KnownPoolDeleteRefusalUserKind {
  return (
    typeof value === "string" &&
    (POOL_DELETE_REFUSAL_USER_KINDS as readonly string[]).includes(value)
  );
}

export function isPoolDeleteRefusal(value: unknown): value is PoolDeleteRefusal {
  return (
    isRecord(value) &&
    value.ok === false &&
    value.code === "pool_in_use" &&
    typeof value.poolId === "string" &&
    typeof value.poolName === "string" &&
    Array.isArray(value.users) &&
    typeof value.message === "string"
  );
}

export function splitPoolDeleteRefusalUsers(users: readonly PoolDeleteRefusalUser[]): {
  usedBy: PoolDeleteRefusalUser[];
  onlyInPoolAccounts: PoolDeleteRefusalUser[];
} {
  const usedBy: PoolDeleteRefusalUser[] = [];
  const onlyInPoolAccounts: PoolDeleteRefusalUser[] = [];
  for (const user of users) {
    if (user.kind === "account") {
      onlyInPoolAccounts.push(user);
    } else {
      usedBy.push(user);
    }
  }
  return { usedBy, onlyInPoolAccounts };
}

function formatNameList(names: readonly string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function formatAccountOnlyInPoolLine(accountName: string): string {
  return `${accountName} is only in this pool: add it to another pool or disconnect it first.`;
}

export function formatPoolInUseMessage(
  poolName: string,
  users: readonly PoolDeleteRefusalUser[],
): string {
  const { usedBy, onlyInPoolAccounts } = splitPoolDeleteRefusalUsers(users);
  if (usedBy.length > 0) {
    const shown = usedBy.slice(0, 5).map((u) => u.name);
    const rest = Math.max(0, usedBy.length - shown.length);
    const list = rest > 0 ? `${shown.join(", ")} and ${rest} more` : formatNameList(shown);
    return `${poolName} is still used by ${list}. Move them to another pool first.`;
  }
  if (onlyInPoolAccounts.length === 1) {
    return formatAccountOnlyInPoolLine(onlyInPoolAccounts[0]?.name ?? "This account");
  }
  if (onlyInPoolAccounts.length > 1) {
    return `${formatNameList(onlyInPoolAccounts.map((a) => a.name))} are only in this pool: add them to another pool or disconnect them first.`;
  }
  return `${poolName} is still in use. Move what uses it to another pool first.`;
}

export function poolDeleteRefusalHeadline(refusal: PoolDeleteRefusal): string {
  const { usedBy, onlyInPoolAccounts } = splitPoolDeleteRefusalUsers(refusal.users);
  if (usedBy.length > 0) {
    return formatPoolInUseMessage(refusal.poolName, usedBy);
  }
  if (onlyInPoolAccounts.length === 1) {
    return `This account is only in ${refusal.poolName}.`;
  }
  if (onlyInPoolAccounts.length > 1) {
    return `These accounts are only in ${refusal.poolName}.`;
  }
  return refusal.message;
}

function parseRefusalUsers(raw: unknown): PoolDeleteRefusalUser[] {
  if (!Array.isArray(raw)) return [];
  const out: PoolDeleteRefusalUser[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const kind = typeof item.kind === "string" ? item.kind.trim() : "";
    if (!kind) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
    out.push({ kind, id, name });
  }
  return out;
}

/**
 * Single wire reader for `pools.delete` `pool_in_use` refusals.
 * Accepts the gateway error envelope (`{ ok: false, error: { code, message, details }, payload? }`),
 * a `payload`-wrapped refusal, and the flat refusal payload (`{ ok: false, code, poolId, poolName, users, message }`).
 */
export function readPoolInUseRefusal(
  raw: unknown,
  fallback?: { poolId?: string; poolName?: string },
): PoolDeleteRefusal | null {
  if (!isRecord(raw) || raw.ok === true) return null;

  const payload = isRecord(raw.payload) && raw.payload.code === "pool_in_use" ? raw.payload : null;
  let details: Record<string, unknown> | null = null;
  let rawMessage: unknown;

  if (isRecord(raw.error) && raw.error.code === "pool_in_use") {
    details = isRecord(raw.error.details) ? raw.error.details : (payload ?? raw.error);
    rawMessage = raw.error.message ?? details.message;
  } else if (payload) {
    details = payload;
    rawMessage = payload.message;
  } else if (raw.code === "pool_in_use") {
    details = raw;
    rawMessage = raw.message;
  } else {
    return null;
  }

  const poolId =
    typeof details.poolId === "string" && details.poolId.trim()
      ? details.poolId.trim()
      : (fallback?.poolId?.trim() ?? "");
  const poolName =
    typeof details.poolName === "string" && details.poolName.trim()
      ? details.poolName.trim()
      : (fallback?.poolName?.trim() || poolId || "This pool");
  const users = parseRefusalUsers(details.users);
  const message =
    typeof rawMessage === "string" && rawMessage.trim()
      ? rawMessage.trim()
      : formatPoolInUseMessage(poolName, users);

  return {
    ok: false,
    code: "pool_in_use",
    poolId,
    poolName,
    users,
    message,
  };
}
