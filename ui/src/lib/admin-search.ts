import { ADMIN_NAV, type NavGates, type NavNode, filterNavTree } from "@/components/nav/nav-tree";

/**
 * Admin search: the header box looks through the Admin menu itself rather than
 * the cross-index content search.
 *
 * In Admin the operator is looking for a PAGE ("where do I set the image
 * model?"), not a chat or a file, and the thing that knows every page is the
 * menu. Matching the description as well as the label means the question can be
 * asked in the operator's words rather than ours: "spend" finds Usage, "keys"
 * finds Vault.
 */
export interface AdminSearchResult {
  key: string;
  label: string;
  /** The group the page sits in, for context in the result row. Empty at top level. */
  group: string;
  to: string;
  description: string;
}

function flatten(tree: readonly NavNode[]): AdminSearchResult[] {
  const rows: AdminSearchResult[] = [];
  for (const node of tree) {
    if (node.to) {
      rows.push({
        key: node.key,
        label: node.label,
        group: "",
        to: node.to,
        description: node.description ?? "",
      });
    }
    for (const child of node.children ?? []) {
      if (!child.to) continue;
      rows.push({
        key: child.key,
        label: child.label,
        group: node.label,
        to: child.to,
        description: child.description ?? "",
      });
    }
  }
  return rows;
}

/** Every Admin page the operator can currently reach, gates applied. */
export function adminSearchIndex(gates: NavGates): AdminSearchResult[] {
  return flatten(filterNavTree(ADMIN_NAV, gates));
}

/**
 * Rank: label prefix, then label substring, then group, then description. A
 * page whose NAME matches should never sit below one that merely mentions the
 * word in its description.
 */
function score(row: AdminSearchResult, query: string): number {
  const label = row.label.toLowerCase();
  if (label.startsWith(query)) return 0;
  if (label.includes(query)) return 1;
  if (row.group.toLowerCase().includes(query)) return 2;
  if (row.description.toLowerCase().includes(query)) return 3;
  return -1;
}

export function searchAdminPages(
  query: string,
  gates: NavGates,
  limit = 8,
): AdminSearchResult[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];
  return adminSearchIndex(gates)
    .map((row) => ({ row, rank: score(row, trimmed) }))
    .filter(({ rank }) => rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.row.label.localeCompare(b.row.label))
    .slice(0, limit)
    .map(({ row }) => row);
}
