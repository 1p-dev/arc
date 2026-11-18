/**
 * Which chats a Trash purge deletes: the one reading the `trash` tool takes when it asks, the gateway takes before
 * the card is raised, and the purge takes again at the operator's Allow (`agents/tools/sessions/trash-purge.ts`). The
 * three must agree on the exact keys, or nothing is deleted, so there is one reader.
 *
 * A purge deletes subtrees: each root chat takes every linked child chat in the Trash with it, as the Trash page's
 * own delete does, hidden runs and children filed under another project included. So the count is the union of the
 * roots' subtrees, which can be more than the rows a project's list shows. The read is synchronous (node:sqlite), so
 * it is one consistent look at the Trash.
 */

import { createHash } from "node:crypto";
import { getProject } from "../projects/store.js";
import { trashChatList, trashChatSubtreeKeys, type TrashedChatListOptions } from "./chat-trash.js";
import { getTrashItem } from "./store.js";
import { CHAT_TRASH_TYPE } from "./types.js";

/**
 * What the Trash page leaves out of its list: the sidebar's structural hides (a subagent, a flowdown run and a cron
 * run are not chats anywhere) with its carve-outs, and not the passthrough hide, which the page opts out of. The UI's
 * copy is `CHAT_TRASH_VISIBILITY_PARAMS` (ui/src/lib/chat-trash.ts), pinned by `purge-scope.ui-parity.test.ts`.
 */
export const TRASH_PAGE_VISIBILITY = {
  excludeSessionKeyContains: [":subagent:", ":flowdown:", ":cron:"],
  allowSessionKeyContains: [":subagent:a2a-", ":subagent:job-", "agent:passthrough:aa:"],
} as const;

export type TrashListScope = { projectId?: string; includeHidden?: boolean };

/** The list filters for a scope: the Trash page's, or every row when the hidden runs are asked for. */
export function trashListFilters(scope: TrashListScope): Omit<TrashedChatListOptions, "limit" | "skip" | "offset"> {
  return {
    ...(scope.projectId ? { projectId: scope.projectId } : {}),
    ...(scope.includeHidden
      ? {}
      : {
          excludeSessionKeyContains: [...TRASH_PAGE_VISIBILITY.excludeSessionKeyContains],
          allowSessionKeyContains: [...TRASH_PAGE_VISIBILITY.allowSessionKeyContains],
        }),
  };
}

export type TrashPurgeScope =
  | { scope: "selection"; keys: readonly string[] }
  | { scope: "project"; projectId: string; includeHidden?: boolean }
  | { scope: "all"; includeHidden?: boolean };

export type TrashPurgeSet = {
  /** The chats deleted one by one, each with its subtree, parents before nothing: no root is under another. */
  roots: string[];
  /** Every chat it deletes, sorted. */
  keys: string[];
  count: number;
  /** sha256 of `keys`, one per line: what the card holds. */
  digest: string;
  /** selection: the chosen keys that are not in the Trash. */
  missing: string[];
};

const PAGE = 500;

function digestOf(keys: readonly string[]): string {
  return createHash("sha256").update(keys.join("\n")).digest("hex");
}

/** The roots a set of keys reduces to: every key not inside another key's subtree. */
function rootsOf(candidates: readonly string[]): { roots: string[]; keys: Set<string> } {
  const subtrees = new Map(candidates.map((key) => [key, new Set(trashChatSubtreeKeys(key))]));
  const roots = candidates.filter(
    (key) => ![...subtrees].some(([other, subtree]) => other !== key && subtree.has(key)),
  );
  const keys = new Set<string>();
  for (const root of roots) {
    for (const key of subtrees.get(root) ?? []) {
      keys.add(key);
    }
  }
  return { roots, keys };
}

/** Every row a filtered list holds, read page by page in one synchronous pass. */
function listedRows(scope: TrashListScope): Array<{ key: string; parentKey: string | null }> {
  const filters = trashListFilters(scope);
  const rows: Array<{ key: string; parentKey: string | null }> = [];
  for (let skip = 0; ; skip += PAGE) {
    const page = trashChatList({ ...filters, limit: PAGE, skip });
    rows.push(...page.map((row) => ({ key: row.key, parentKey: row.parentKey })));
    if (page.length < PAGE) {
      return rows;
    }
  }
}

/** The exact chats a purge of this scope deletes now. */
export function readTrashPurgeSet(scope: TrashPurgeScope): TrashPurgeSet {
  let candidates: string[];
  let missing: string[] = [];
  if (scope.scope === "selection") {
    const chosen = [...new Set(scope.keys.map((key) => key.trim()).filter(Boolean))];
    missing = chosen.filter((key) => !getTrashItem(CHAT_TRASH_TYPE, key));
    candidates = chosen.filter((key) => !missing.includes(key));
  } else {
    const listed = listedRows({
      ...(scope.scope === "project" ? { projectId: scope.projectId } : {}),
      includeHidden: scope.includeHidden === true,
    });
    // A row whose parent is listed goes with its parent; any other row is a root of its own.
    const listedKeys = new Set(listed.map((row) => row.key));
    candidates = listed
      .filter((row) => !row.parentKey || !listedKeys.has(row.parentKey))
      .map((row) => row.key);
  }
  const { roots, keys } = rootsOf(candidates);
  const sorted = [...keys].toSorted();
  return { roots, keys: sorted, count: sorted.length, digest: digestOf(sorted), missing };
}

/** A project's name as the pages show it, or its id when the project is gone and only its Trash is left. */
export function trashProjectName(projectId: string): string {
  try {
    return getProject(projectId)?.name ?? projectId;
  } catch {
    return projectId;
  }
}
