import type { OrgChartNode } from "./types";

/** Every id in a tree, at every level. */
export function idsOf(nodes: readonly OrgChartNode[], into = new Set<string>()): Set<string> {
  for (const node of nodes) {
    into.add(node.id);
    idsOf(node.children ?? [], into);
  }
  return into;
}

/** A tree's shape: its ids, in order, and where each sits. Two trees of one shape differ in what the nodes say, not in what is there. */
export function shapeOf(nodes: readonly OrgChartNode[]): string {
  return nodes.map((node) => `${JSON.stringify(node.id)}[${shapeOf(node.children ?? [])}]`).join(",");
}

/** The ids under (and including) each of `nodes`. */
function subtreeIds(nodes: readonly OrgChartNode[]): string[] {
  return [...idsOf(nodes)];
}

/**
 * The tree a chart draws while a change leaves: `next`, with each node of `prev` that is gone put back where it stood
 * among its parent's children (at its old place, or the end when the row is shorter now), so it can fade out before it
 * is dropped. A node that has only moved to another parent is not gone; it is drawn once, where `next` has it. Returns
 * the merged tree and the ids that are leaving, a whole branch at a time.
 */
export function mergeLeaving(prev: readonly OrgChartNode[], next: readonly OrgChartNode[]): { tree: OrgChartNode[]; leaving: Set<string> } {
  const kept = idsOf(next);
  const leaving = new Set<string>();
  const merge = (before: readonly OrgChartNode[], after: readonly OrgChartNode[]): OrgChartNode[] => {
    const beforeById = new Map(before.map((node) => [node.id, node]));
    const row = after.map((node): OrgChartNode => {
      const old = beforeById.get(node.id);
      return old || node.children?.length ? { ...node, children: merge(old?.children ?? [], node.children ?? []) } : node;
    });
    before.forEach((old, index) => {
      if (kept.has(old.id)) return;
      for (const id of subtreeIds([old])) leaving.add(id);
      row.splice(Math.min(index, row.length), 0, old);
    });
    return row;
  };
  return { tree: merge(prev, next), leaving };
}
