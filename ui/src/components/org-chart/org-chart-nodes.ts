import type { OrgChartNode } from "./types";

/**
 * The node a chart opens centred on: the first node of the top row with anything under it, else the first node. A
 * caller that knows better names its own (`focusId`).
 */
export function defaultFocusId(nodes: readonly OrgChartNode[]): string | null {
  return (nodes.find((node) => (node.children?.length ?? 0) > 0) ?? nodes[0])?.id ?? null;
}

/** A chart's node in the DOM, found by its id, for the viewport to centre on. */
export function nodeElement(root: HTMLElement, id: string | null): Element | null {
  if (!id) return null;
  return Array.from(root.querySelectorAll("[data-org-chart-node]")).find((node) => node.getAttribute("data-org-chart-node") === id) ?? null;
}

/** The number of nodes in a tree, counting every level. */
export function countNodes(nodes: readonly OrgChartNode[]): number {
  return nodes.reduce((total, node) => total + 1 + countNodes(node.children ?? []), 0);
}
