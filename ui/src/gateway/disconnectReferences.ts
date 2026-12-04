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

/** The `references_left` answer of a refused removal, or undefined for anything else. */
export function referencesLeftOf(res: { ok: boolean; payload?: unknown }): ReferencesLeft | undefined {
  if (res.ok) return undefined;
  const body = res.payload as { error?: unknown; message?: unknown; check?: Record<string, unknown> } | undefined;
  const check = body?.check;
  if (body?.error !== "references_left" || !check || typeof check.fingerprint !== "string") return undefined;
  const rawCounts = (check.counts ?? {}) as Record<string, unknown>;
  const counts = Object.fromEntries(
    DISCONNECT_GROUPS.map((group) => {
      const n = rawCounts[group];
      return [group, typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0];
    }),
  ) as Record<DisconnectGroup, number>;
  const seenChats = new Set<string>();
  const references: DisconnectReference[] = [];
  if (Array.isArray(check.references)) {
    for (const ref of check.references) {
      const { group, where, sessionKey: rawSessionKey } = (ref ?? {}) as {
        group?: unknown;
        where?: unknown;
        sessionKey?: unknown;
      };
      if (!isGroup(group) || typeof where !== "string") continue;
      if (group === "chats") {
        const sessionKey =
          typeof rawSessionKey === "string" && rawSessionKey.trim()
            ? rawSessionKey.trim()
            : chatSessionKeyOf(where);
        if (sessionKey) {
          if (seenChats.has(sessionKey)) continue;
          seenChats.add(sessionKey);
          references.push({ group, where, sessionKey });
          continue;
        }
      }
      references.push({ group, where });
    }
  }
  return {
    from: typeof check.from === "string" ? check.from : "",
    message: typeof body.message === "string" ? body.message : "",
    counts,
    total: DISCONNECT_GROUPS.reduce((sum, group) => sum + counts[group], 0),
    references,
    more: typeof check.more === "number" && check.more > 0 ? Math.floor(check.more) : 0,
    unread: Array.isArray(check.unread)
      ? check.unread.filter((line): line is string => typeof line === "string" && line.length > 0).slice(0, 5)
      : [],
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
