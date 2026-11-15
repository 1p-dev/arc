import type { NavNode } from "@/components/nav/nav-tree";

/**
 * The Admin pages the account panel offers (Frank, 2026-11-15: "the main things from admin"), read from the Admin
 * tree (`ADMIN_NAV`) by key, so each tile's name, icon and route are the page's own and cannot drift from the menu,
 * the hubs and the Overview.
 *
 * The tiles are six of the tree's most-used pages (`common`), in the order an operator reaches for them: the AI
 * accounts and their models, the spend, what waits to be answered on Sharing, the Vault and the machine's health.
 * Three of them carry the hubs' live hints (Accounts, Sharing, Resources).
 *
 * The rows under them keep what the old account menu offered that is not a tile, Runtime, and end with the way into
 * the rest of Admin, its Overview.
 */
export const ACCOUNT_PANEL_TILE_KEYS = [
  "admin-providers",
  "admin-agent-models",
  "admin-usage",
  "admin-agent-connections",
  "admin-vault",
  "admin-resources",
] as const;

export const ACCOUNT_PANEL_ROW_KEYS = ["admin-maintenance", "admin-overview"] as const;

/** The Overview's row reads "Admin overview": in the panel, "Overview" alone would not say of what. */
export const ADMIN_OVERVIEW_ROW = { label: "Admin overview" } as const;

function byKey(tree: readonly NavNode[]): Map<string, NavNode> {
  const nodes = new Map<string, NavNode>();
  const walk = (list: readonly NavNode[]) => {
    for (const node of list) {
      nodes.set(node.key, node);
      if (node.children) walk(node.children);
    }
  };
  walk(tree);
  return nodes;
}

/**
 * The panel's tiles and rows from a gated Admin tree (`useAdminNavTree`), in the panel's order. A page the tree
 * does not hold (gated off) is left out rather than shown dead.
 */
export function accountPanelPages(tree: readonly NavNode[]): { tiles: NavNode[]; rows: NavNode[] } {
  const nodes = byKey(tree);
  const pick = (keys: readonly string[]) =>
    keys.map((key) => nodes.get(key)).filter((node): node is NavNode => node?.to !== undefined);
  return { tiles: pick(ACCOUNT_PANEL_TILE_KEYS), rows: pick(ACCOUNT_PANEL_ROW_KEYS) };
}
