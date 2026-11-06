/**
 * The files the person took off a card's lists of files, kept in this tab's sessionStorage under
 * `uc-files:<uiId>:<round>`, by each list's component id. The card's draft (draft.ts) belongs to one revision, and the
 * agent's update starts a new one, so a removal kept only there came back after a remount or a reload once the agent
 * had changed the card; this store outlives revisions and lasts the round, so a removal stays until the person puts the
 * file back or answers. Storage that is missing, full or blocked (a private window) leaves the list working on the open
 * page alone, as before.
 */

const PREFIX = "uc-files:";

const keyOf = (uiId: string, round: number) => `${PREFIX}${uiId}:${round}`;

function store(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function readAll(uiId: string, round: number): Record<string, string[]> {
  try {
    const raw = store()?.getItem(keyOf(uiId, round));
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [listId, paths] of Object.entries(parsed)) {
      if (Array.isArray(paths)) out[listId] = paths.filter((path): path is string => typeof path === "string");
    }
    return out;
  } catch {
    return {};
  }
}

/** The paths the person took off the list `listId` of this card in this round. */
export function readRemovedFiles(uiId: string, round: number, listId: string): string[] {
  return readAll(uiId, round)[listId] ?? [];
}

/** Keep the paths the person took off the list `listId` of this card in this round. */
export function writeRemovedFiles(uiId: string, round: number, listId: string, paths: readonly string[]): void {
  const storage = store();
  if (!storage) return;
  try {
    storage.setItem(keyOf(uiId, round), JSON.stringify({ ...readAll(uiId, round), [listId]: [...paths] }));
  } catch {
    // Full or blocked: the removal holds on the open page only.
  }
}
