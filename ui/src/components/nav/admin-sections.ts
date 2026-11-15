import type { NavNode } from "./nav-tree";

/**
 * The Admin sections, read from the Admin tree (`ADMIN_NAV`, nav-tree.ts) and
 * nowhere else: each group is a section with a hub page of its own at its `to`
 * (operator, 2026-11-15). The hub pages, their routes, the Overview's panels
 * and the rail's quick menus all ask here, so they show the same sections,
 * summaries and most-used pages as the menu.
 */

/** The sections a tree holds: every group with a hub page, in menu order. */
export function adminSections(tree: readonly NavNode[]): NavNode[] {
  return tree.filter((node) => Boolean(node.children?.length) && node.to !== undefined);
}

/** The section whose hub page is `route`, or null. */
export function adminSectionByRoute(tree: readonly NavNode[], route: string): NavNode | null {
  return tree.find((node) => node.children !== undefined && node.to === route) ?? null;
}

/**
 * A section's pages as its hub shows them: the most-used pages as tiles, in
 * the tree's order, then the rest.
 */
export function sectionPages(section: NavNode): { common: NavNode[]; rest: NavNode[] } {
  const pages = (section.children ?? []).filter((page) => page.to !== undefined);
  return {
    common: pages.filter((page) => page.common),
    rest: pages.filter((page) => !page.common),
  };
}

/**
 * The Overview's own order (Frank, 2026-11-15: "put ai providers first, then
 * runtime, then communications"): AI Providers, then Installation, the section
 * holding Runtime, then Communications, then the rest in the menu's order. The
 * menu and the rail keep the tree's order.
 */
const OVERVIEW_LEADING_SECTIONS: readonly string[] = ["admin-models", "admin-instance", "admin-connections"];

/** On the Overview, Runtime leads Installation's tiles, for the same ask. */
const OVERVIEW_LEADING_TILES: readonly string[] = ["admin-maintenance"];

/** Leading keys first, in their own order, then everything else in the order given. */
function leadWith(nodes: readonly NavNode[], leading: readonly string[]): NavNode[] {
  const rank = (node: NavNode) => {
    const at = leading.indexOf(node.key);
    return at === -1 ? leading.length : at;
  };
  return nodes.map((node, index) => ({ node, index })).sort((a, b) => rank(a.node) - rank(b.node) || a.index - b.index).map(({ node }) => node);
}

/** The sections as the Overview shows them, in its own order. */
export function overviewSections(tree: readonly NavNode[]): NavNode[] {
  return leadWith(adminSections(tree), OVERVIEW_LEADING_SECTIONS);
}

/** A section's pages as its Overview panel shows them: the tiles, Runtime first, then the rest. */
export function overviewSectionPages(section: NavNode): { common: NavNode[]; rest: NavNode[] } {
  const { common, rest } = sectionPages(section);
  return { common: leadWith(common, OVERVIEW_LEADING_TILES), rest };
}
