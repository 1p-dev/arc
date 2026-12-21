/**
 * A disconnect that still has things naming the connection (T-763d03a052cd): `providers.delete`, and
 * `onboard.auth.remove` when it takes a provider's last account, answer `references_left` with the counted list and
 * remove nothing. The page asks with the list; the same call sent again with `acknowledgeReferences` set to the
 * list's fingerprint goes ahead (`runtime/src/gateway/server-methods/disconnect-references.ts`).
 */

export const DISCONNECT_GROUPS = ["harnessAgents", "cronJobs", "chats", "routing", "settings"] as const;
export type DisconnectGroup = (typeof DISCONNECT_GROUPS)[number];

export type DisconnectReference = {
  group: DisconnectGroup;
  where: string;
  /** For `chats`, the session key parsed out of `where` (or sent directly) so the UI resolves its title and link. */
  sessionKey?: string;
};

export type ReferencesLeft = {
  from: string;
  message: string;
  /**
   * True when something other than chats still names the connection: the runtime refuses and no acknowledgement lets
   * it through, so the page only shows the list. False when only chats do: one confirm goes ahead. An answer
   * without it (an older runtime) is read as refusing.
   */
  refuses: boolean;
  counts: Record<DisconnectGroup, number>;
  total: number;
  references: DisconnectReference[];
  more: number;
  /** Stores the check could not read, so the counts may be short. */
  unread: string[];
  fingerprint: string;
};

const GROUP_WORDS: Record<DisconnectGroup, [one: string, many: string]> = {
  harnessAgents: ["harness agent", "harness agents"],
  cronJobs: ["cron job", "cron jobs"],
  chats: ["chat", "chats"],
  routing: ["routing chain or fallback", "routing chains and fallbacks"],
  settings: ["model setting", "model settings"],
};

const CHAT_WHERE_PREFIX = /^(?:chat route|route activation|chat)\s+(\S+)/u;

/** Extract a chat's session key from a runtime `chats` reference (`chat <key> <field>`, `chat route <key>`, `route activation <key>`). */
export function chatSessionKeyOf(where: string): string | undefined {
  const trimmed = where.trim();
  if (!trimmed) return undefined;
  const match = CHAT_WHERE_PREFIX.exec(trimmed);
  if (match?.[1]) return match[1];
  return !/\s/u.test(trimmed) && trimmed.includes(":") ? trimmed : undefined;
}

function isGroup(value: unknown): value is DisconnectGroup {
  return typeof value === "string" && (DISCONNECT_GROUPS as readonly string[]).includes(value);
}

/** The listed places, each chat once by its session key; anything unreadable is dropped. */
function readReferences<G extends string>(
  raw: unknown,
  known: (value: unknown) => value is G,
): Array<{ group: G; where: string; sessionKey?: string }> {
  const seenChats = new Set<string>();
  const references: Array<{ group: G; where: string; sessionKey?: string }> = [];
  if (!Array.isArray(raw)) return references;
  for (const ref of raw) {
    const { group, where, sessionKey: rawSessionKey } = (ref ?? {}) as {
      group?: unknown;
      where?: unknown;
      sessionKey?: unknown;
    };
    if (!known(group) || typeof where !== "string") continue;
    if (group === "chats") {
      const sessionKey =
        typeof rawSessionKey === "string" && rawSessionKey.trim() ? rawSessionKey.trim() : chatSessionKeyOf(where);
      if (sessionKey) {
        if (seenChats.has(sessionKey)) continue;
        seenChats.add(sessionKey);
        references.push({ group, where, sessionKey });
        continue;
      }
    }
    references.push({ group, where });
  }
  return references;
}

function readCount(raw: Record<string, unknown>, group: string): number {
  const n = raw[group];
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function readUnread(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((line): line is string => typeof line === "string" && line.length > 0).slice(0, 5)
    : [];
}

/** The `references_left` answer of a refused removal, or undefined for anything else. */
export function referencesLeftOf(res: { ok: boolean; payload?: unknown }): ReferencesLeft | undefined {
  if (res.ok) return undefined;
  const body = res.payload as { error?: unknown; message?: unknown; check?: Record<string, unknown> } | undefined;
  const check = body?.check;
  if (body?.error !== "references_left" || !check || typeof check.fingerprint !== "string") return undefined;
  const rawCounts = (check.counts ?? {}) as Record<string, unknown>;
  const counts = Object.fromEntries(
    DISCONNECT_GROUPS.map((group) => [group, readCount(rawCounts, group)]),
  ) as Record<DisconnectGroup, number>;
  const references = readReferences(check.references, isGroup);
  return {
    from: typeof check.from === "string" ? check.from : "",
    message: typeof body.message === "string" ? body.message : "",
    refuses: (body as { refuses?: unknown }).refuses !== false,
    counts,
    total: DISCONNECT_GROUPS.reduce((sum, group) => sum + counts[group], 0),
    references,
    more: typeof check.more === "number" && check.more > 0 ? Math.floor(check.more) : 0,
    unread: readUnread(check.unread),
    fingerprint: check.fingerprint,
  };
}

/** One line per group that has any: "2 harness agents", "1 cron job". */
export function referencesCountLines(left: Pick<ReferencesLeft, "counts">): Array<{ group: DisconnectGroup; text: string }> {
  return DISCONNECT_GROUPS.filter((group) => left.counts[group] > 0).map((group) => {
    const n = left.counts[group];
    return { group, text: `${n} ${GROUP_WORDS[group][n === 1 ? 0 : 1]}` };
  });
}

/**
 * Removing any account while things depend on it: `onboard.auth.remove` answers `account_dependents_left`
 * before any other ask and removes nothing. Chats pinned to it only inform (one confirm, sent again with
 * `acknowledgeDependents` set to the fingerprint); anything else refuses until each listed place is changed to another
 * account (`runtime/src/gateway/server-methods/disconnect-references.ts` `accountDependentsGate`).
 */
export const ACCOUNT_DEPENDENT_GROUPS = [
  "chats",
  "spawnedChats",
  "harnessAgents",
  "cronJobs",
  "routing",
  "settings",
  "authOrder",
  "pools",
  "emptiedPools",
] as const;
export type AccountDependentGroup = (typeof ACCOUNT_DEPENDENT_GROUPS)[number];

/** The order places are named in; spawned chats are not listed one by one but per spawning agent. */
export const ACCOUNT_NAMED_GROUPS = [
  "harnessAgents",
  "cronJobs",
  "chats",
  "routing",
  "settings",
  "authOrder",
  "pools",
  "emptiedPools",
] as const satisfies readonly AccountDependentGroup[];

export type AccountDependentReference = {
  group: AccountDependentGroup;
  where: string;
  sessionKey?: string;
};

export type AccountDependentsLeft = {
  accounts: string[];
  message: string;
  /** True when anything but chats depends on it: nothing lets it through. Missing reads as refusing. */
  refuses: boolean;
  counts: Record<AccountDependentGroup, number>;
  total: number;
  references: AccountDependentReference[];
  more: number;
  /** Spawned chats pinned to it, one line per spawning agent. */
  spawnedBy: Array<{ agentId: string; chats: number }>;
  unread: string[];
  fingerprint: string;
};

function isAccountGroup(value: unknown): value is AccountDependentGroup {
  return typeof value === "string" && (ACCOUNT_DEPENDENT_GROUPS as readonly string[]).includes(value);
}

/** The `account_dependents_left` answer of a refused account removal, or undefined for anything else. */
export function accountDependentsLeftOf(res: { ok: boolean; payload?: unknown }): AccountDependentsLeft | undefined {
  if (res.ok) return undefined;
  const body = res.payload as
    | { error?: unknown; message?: unknown; refuses?: unknown; check?: Record<string, unknown> }
    | undefined;
  const check = body?.check;
  if (body?.error !== "account_dependents_left" || !check || typeof check.fingerprint !== "string") return undefined;
  const rawCounts = (check.counts ?? {}) as Record<string, unknown>;
  const counts = Object.fromEntries(
    ACCOUNT_DEPENDENT_GROUPS.map((group) => [group, readCount(rawCounts, group)]),
  ) as Record<AccountDependentGroup, number>;
  const spawnedBy: AccountDependentsLeft["spawnedBy"] = [];
  if (Array.isArray(check.spawnedBy)) {
    for (const line of check.spawnedBy) {
      const { agentId, chats } = (line ?? {}) as { agentId?: unknown; chats?: unknown };
      if (typeof agentId !== "string" || !agentId.trim()) continue;
      if (typeof chats !== "number" || !Number.isFinite(chats) || chats < 1) continue;
      spawnedBy.push({ agentId: agentId.trim(), chats: Math.floor(chats) });
    }
  }
  return {
    accounts: Array.isArray(check.accounts)
      ? check.accounts.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [],
    message: typeof body.message === "string" ? body.message : "",
    refuses: body.refuses !== false,
    counts,
    total: ACCOUNT_DEPENDENT_GROUPS.reduce((sum, group) => sum + counts[group], 0),
    references: readReferences(check.references, isAccountGroup).filter((ref) => ref.group !== "spawnedChats"),
    more: typeof check.more === "number" && check.more > 0 ? Math.floor(check.more) : 0,
    spawnedBy,
    unread: readUnread(check.unread),
    fingerprint: check.fingerprint,
  };
}

const ACCOUNT_GROUP_WORDS: Record<AccountDependentGroup, [one: string, many: string]> = {
  chats: ["chat", "chats"],
  spawnedChats: ["spawned chat", "spawned chats"],
  harnessAgents: GROUP_WORDS.harnessAgents,
  cronJobs: GROUP_WORDS.cronJobs,
  routing: GROUP_WORDS.routing,
  settings: GROUP_WORDS.settings,
  authOrder: ["account order it would leave empty", "account orders it would leave empty"],
  pools: ["account pool it would leave empty", "account pools it would leave empty"],
  emptiedPools: ["account pool left empty", "account pools left empty"],
};

/** One line per group that has any: "2 chats", "1 account pool it would leave empty". */
export function accountDependentsCountLines(
  left: Pick<AccountDependentsLeft, "counts">,
): Array<{ group: AccountDependentGroup; text: string }> {
  return ACCOUNT_DEPENDENT_GROUPS.filter((group) => left.counts[group] > 0).map((group) => {
    const n = left.counts[group];
    return { group, text: `${n} ${ACCOUNT_GROUP_WORDS[group][n === 1 ? 0 : 1]}` };
  });
}
