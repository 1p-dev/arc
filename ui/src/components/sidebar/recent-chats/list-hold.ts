/**
 * The order of the chat list while somebody's hand is on it: the screen never moves under input.
 * A row keeps its place and what is new above waits, while the text and marks of the rows on screen go on updating.
 * The rules; `useHandOnList` says when, and `useHeld` applies them.
 */
import type { SessionTeam } from "@/hooks/useSessionTeam";

type Row = { key: string; updatedAt?: number | null };

/**
 * Chats started by pressing a line of the list itself (Things to try). The press leaves the hand on the list, and the
 * line leaves it for the chat, so the chat does not wait for the hand to go: without it the line just vanished.
 */
const startedFromList = new Set<string>();
export function noteChatStartedFromList(sessionKey: string): void {
  startedFromList.add(sessionKey);
}

/** Where `row` goes among `rows`: by time, or in front of the row it has under it in `live`. */
function placeOf<R extends Row>(row: R, rows: readonly R[], live: readonly R[], byTime: boolean): number {
  const next = byTime ? undefined : live.slice(live.indexOf(row) + 1).find((later) => rows.some((held) => held.key === later.key));
  const at = byTime
    ? rows.findIndex((held) => (held.updatedAt ?? 0) < (row.updatedAt ?? 0))
    : rows.findIndex((held) => held.key === next?.key);
  return at < 0 ? rows.length : at;
}

/**
 * `live` in the order `shown` has on screen.
 *
 * - A row that is gone from the list goes at once: it can't be opened any more.
 * - A row that comes after all the others is added: more of the list was loaded.
 * - Any other row that is new to this list waits, unless it is in `known`, the rows the list held already. Then it only
 *   changed its section, as a chat does that the person pins, unpins or files, and it goes to its place at once. So
 *   does a chat started from a line of the list (`noteChatStartedFromList`).
 *
 * With `byTime` the list is ordered by time, and a row keeps the time it had: the day headings go by it, so a new one
 * would stand under the wrong day.
 */
export function holdRows<R extends Row>(shown: readonly R[], live: R[], known: ReadonlySet<string>, byTime: boolean): R[] {
  const liveByKey = new Map(live.map((row) => [row.key, row]));
  const rows = shown.flatMap((was) => {
    const now = liveByKey.get(was.key);
    if (!now) return [];
    return [byTime && now.updatedAt !== was.updatedAt ? { ...now, updatedAt: was.updatedAt } : now];
  });
  const kept = new Set(rows.map((row) => row.key));
  for (const row of live) {
    if (kept.has(row.key)) continue;
    const at = placeOf(row, rows, live, byTime);
    if (at === rows.length || known.has(row.key) || startedFromList.has(row.key)) rows.splice(at, 0, row);
  }
  return rows.length === live.length && rows.every((row, index) => row === live[index]) ? live : rows;
}

/** The same for the rows of every folder. */
export function holdFolderRows<R extends Row>(
  shown: ReadonlyMap<string, R[]>,
  live: Map<string, R[]>,
  known: ReadonlySet<string>,
): Map<string, R[]> {
  return new Map([...live].map(([folderId, rows]) => [folderId, holdRows(shown.get(folderId) ?? [], rows, known, true)]));
}

/**
 * The open chat's team with its helpers in the order on screen. The answer holds only the newest few, so while there are
 * more, one that is missing from it was pushed out by a newer one and stays. The newer one waits. The leads keep their
 * time, which places the stand-in for a parent that is not listed. Another chat's team is taken as it is.
 */
export function holdTeam(shown: SessionTeam | null, live: SessionTeam | null): SessionTeam | null {
  if (!shown?.current || !live?.current || shown.current.key !== live.current.key) return live;
  const { active, moreCount } = live.helpers;
  const liveByKey = new Map(active.map((row) => [row.key, row]));
  const held = shown.helpers.active.flatMap((row) => liveByKey.get(row.key) ?? (moreCount > 0 ? row : []));
  const heldKeys = new Set(held.map((row) => row.key));
  const lastHeld = active.reduce((last, row, index) => (heldKeys.has(row.key) ? index : last), -1);
  const added = active.slice(lastHeld + 1);
  // "More helpers" is a row too, so it doesn't come for the one that waits.
  const noMoreRow = shown.helpers.moreCount === 0 && added.length === 0;
  const leadTimes = new Map(shown.leads.map((lead) => [lead.key, lead.lastActiveAt]));
  return {
    ...live,
    leads: live.leads.map((lead) => (leadTimes.has(lead.key) ? { ...lead, lastActiveAt: leadTimes.get(lead.key) ?? null } : lead)),
    helpers: {
      active: [...held, ...added],
      moreCount: noMoreRow ? 0 : Math.max(0, active.length + moreCount - held.length - added.length),
    },
  };
}
