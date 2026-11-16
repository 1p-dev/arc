import type { NavNode } from "@/components/nav/nav-tree";
import { fuzzyMatch } from "@/lib/fuzzy-match";

/**
 * Admin search: the field at the top of the Admin Overview and every section's
 * hub page looks through the Admin menu itself, not the cross-index content
 * search (operator, 2026-11-15: "a search ... that searches the menu items and
 * their descriptions (quick access to any setting etc)").
 *
 * In Admin the operator is looking for a PAGE ("where do I set the image
 * model?"), not a chat or a file, and the thing that knows every page is the
 * menu. It reads the gated tree the menu draws (`useAdminNavTree`), so a page
 * the menu hides is never found, and it holds no list of its own.
 *
 * People type plain words (Frank: "they just type account or machine and it
 * finds fuzzy matches"), so matching forgives: partial words, plurals, words
 * in any order, over the name, the section, the node's `keywords` and its line
 * (`description`, or a section's `summary`). Typos are forgiven only when
 * nothing matches as typed, so a short word does not drag in every page with a
 * word one letter away.
 */
export interface AdminSearchResult {
  key: string;
  label: string;
  /** The section the page sits in, for context in the result row. Empty at top level (Overview, the hubs). */
  group: string;
  to: string;
  description: string;
  keywords: readonly string[];
  icon: NavNode["icon"];
}

function row(node: NavNode, group: string): AdminSearchResult | null {
  if (!node.to) return null;
  return {
    key: node.key,
    label: node.label,
    group,
    to: node.to,
    description: node.description ?? node.summary ?? "",
    keywords: node.keywords ?? [],
    icon: node.icon,
  };
}

/** Every page in a tree, in menu order: Overview, then each section's hub followed by its pages. */
export function adminSearchIndex(tree: readonly NavNode[]): AdminSearchResult[] {
  const rows: AdminSearchResult[] = [];
  for (const node of tree) {
    const top = row(node, "");
    if (top) rows.push(top);
    for (const child of node.children ?? []) {
      const page = row(child, node.label);
      if (page) rows.push(page);
    }
  }
  return rows;
}

/**
 * The tier a row falls in, lower first, or -1. The name decides first: the
 * whole query as the name, then as its start, then inside it, then every word
 * of the query in the name; then the section and the keywords; then the line.
 * A page whose NAME matches never sits below one that only mentions the word.
 */
function tier(row: AdminSearchResult, query: string, typos: boolean): number {
  const label = row.label.toLowerCase();
  if (!typos) {
    if (label === query) return 0;
    if (label.startsWith(query)) return 1;
    if (label.includes(query)) return 2;
  }
  const options = { typos };
  if (fuzzyMatch(query, [row.label], options)) return 3;
  const named = [row.label, row.group, ...row.keywords];
  if (fuzzyMatch(query, named, options)) return 4;
  if (fuzzyMatch(query, [...named, row.description], options)) return 5;
  return -1;
}

function ranked(rows: readonly AdminSearchResult[], query: string, typos: boolean): AdminSearchResult[] {
  return rows
    .map((entry, index) => ({ entry, index, rank: tier(entry, query, typos) }))
    .filter(({ rank }) => rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ entry }) => entry);
}

/** The pages of `tree` that match `query`, best first and in menu order within a tier; none for a blank query. */
export function searchAdminPages(query: string, tree: readonly NavNode[]): AdminSearchResult[] {
  const normal = query.trim().toLowerCase().replace(/\s+/g, " ");
  // Punctuation alone leaves the matcher no word, and no word matches everything.
  if (!/[\p{L}\p{N}]/u.test(normal)) return [];
  const rows = adminSearchIndex(tree);
  const asTyped = ranked(rows, normal, false);
  return asTyped.length > 0 ? asTyped : ranked(rows, normal, true);
}
