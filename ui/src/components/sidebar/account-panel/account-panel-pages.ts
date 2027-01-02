import type { NavNode } from "@/components/nav/nav-tree";

/** Pages standing in the Settings panel, read by key from `MAIN_NAV` and `ADMIN_NAV`. */
export const SETTINGS_ACTIVITY_KEYS = ["flows", "jobs", "cron", "active-agents"] as const;
export const SETTINGS_AGENTS_DATA_KEYS = ["agents", "teams", "project", "memories", "workspaces", "contacts", "apps"] as const;
export const SETTINGS_ADMIN_KEYS = [
  "admin-overview",
  "admin-providers",
  "admin-routing",
  "admin-agent-connections",
  "admin-vault",
] as const;

/** Admin pages standing in the person's own panel, read by key from `ADMIN_NAV`. */
export const ACCOUNT_OWN_PANEL_KEYS = [
  "admin-usage",
  "admin-resources",
  "admin-external-connections",
  "admin-phone-lines",
  "admin-devices",
] as const;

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

/** Picks navigable nodes from a gated tree in `keys` order, omitting any page the tree left out. */
export function pickNavNodesByKey(tree: readonly NavNode[], keys: readonly string[]): NavNode[] {
  const nodes = byKey(tree);
  return keys.map((key) => nodes.get(key)).filter((node): node is NavNode => node?.to !== undefined);
}
