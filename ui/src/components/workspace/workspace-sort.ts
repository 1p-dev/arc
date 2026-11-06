import type { WorkspaceDirEntry } from "@/gateway/jobsApi";

/**
 * The order a workspace listing shows its entries in, as the person last chose it (persisted per browser). Shared by
 * the listing and by a file tab's previous and next, so stepping through files beside a page follows the order the
 * person sees in the listing (private-repo/1p/plans/panels/ ruling 39).
 */
export type WorkspaceSortKey = "name" | "size" | "date";
export type WorkspaceSortDir = "asc" | "desc";

const SORT_KEYS: WorkspaceSortKey[] = ["name", "size", "date"];
const SORT_DIRS: WorkspaceSortDir[] = ["asc", "desc"];
export const WORKSPACE_SORT_KEY_STORAGE = "workspace-sort-key";
export const WORKSPACE_SORT_DIR_STORAGE = "workspace-sort-dir";

export function readWorkspaceSortKey(): WorkspaceSortKey {
  try {
    const v = localStorage.getItem(WORKSPACE_SORT_KEY_STORAGE);
    return v && SORT_KEYS.includes(v as WorkspaceSortKey) ? (v as WorkspaceSortKey) : "date";
  } catch {
    return "date";
  }
}

export function readWorkspaceSortDir(): WorkspaceSortDir {
  try {
    const v = localStorage.getItem(WORKSPACE_SORT_DIR_STORAGE);
    return v && SORT_DIRS.includes(v as WorkspaceSortDir) ? (v as WorkspaceSortDir) : "desc";
  } catch {
    return "desc";
  }
}

export function sortWorkspaceEntries(
  entries: readonly WorkspaceDirEntry[],
  sortKey: WorkspaceSortKey,
  sortDir: WorkspaceSortDir,
): WorkspaceDirEntry[] {
  const sorted = [...entries];
  sorted.sort((a, b) => {
    // Directories always before files
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    let cmp = 0;
    switch (sortKey) {
      case "name":
        cmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
        break;
      case "size": {
        const aVal = a.kind === "directory" ? (a.childCount ?? 0) : (a.size ?? 0);
        const bVal = b.kind === "directory" ? (b.childCount ?? 0) : (b.size ?? 0);
        cmp = aVal - bVal;
        break;
      }
      case "date":
        cmp = (a.modifiedAt || "").localeCompare(b.modifiedAt || "");
        break;
    }
    return sortDir === "asc" ? cmp : -cmp;
  });
  return sorted;
}
