import { isAcpHarnessSession } from "@/lib/agent-detail-policy";
import type { SessionTeam } from "@/hooks/useSessionTeam";

/**
 * A harness chat is listed once.
 *
 * One the operator can type into is a chat of its own, so the list holds it,
 * and it is also a helper of the chat that started it, so that chat's team
 * lists it under its row when that chat is open (`SidebarTeamRows`). Shown
 * both ways it read as two chats (operator, roll 41, 2026-11-13). While a
 * team lists it, the team's row is the one that stays, with its badge, and the
 * flat row goes; a harness chat no open team lists keeps its flat row, since
 * that is the only place it is.
 *
 * Only harness chats, only those the team draws as a row (its active
 * helpers; "More helpers" are not rows), and only in the views that list
 * chats rather than helpers: under the Helpers filter the flat list is the
 * point.
 */
export function nestedHarnessKeys(teams: ReadonlyArray<SessionTeam | null | undefined>): Set<string> {
  const keys = new Set<string>();
  for (const team of teams) {
    for (const helper of team?.helpers.active ?? []) {
      if (isAcpHarnessSession(helper.key)) keys.add(helper.key.toLowerCase());
    }
  }
  return keys;
}

export function withoutNestedHarnessRows<T extends { key: string }>(rows: T[], nested: ReadonlySet<string>): T[] {
  if (nested.size === 0) return rows;
  return rows.filter((row) => !nested.has(row.key.toLowerCase()));
}

/**
 * The newest activity among the rows a team draws nested (the flat rows `withoutNestedHarnessRows` takes out), or null
 * when there are none: it counts for the row they hang under, so the day those chats were active keeps its heading
 * and the chat sits under the heading of its newest nested chat (`groupByDay`, its `activity` option).
 */
export function latestNestedActivity<T extends { key: string; updatedAt?: number | null }>(
  rows: readonly T[],
  nested: ReadonlySet<string>,
): number | null {
  let latest: number | null = null;
  for (const row of rows) {
    if (!nested.has(row.key.toLowerCase()) || !row.updatedAt) continue;
    latest = latest === null ? row.updatedAt : Math.max(latest, row.updatedAt);
  }
  return latest;
}
