import { cn } from "@/lib/utils";
import { DEFAULT_TRAY_COLUMNS, isTray, traySize } from "./org-chart-layout";
import { OrgChartNodeLine, OrgChartNodeView } from "./OrgChartNodeView";
import type { OrgChartNode } from "./types";

/**
 * The connector lines. A muted tone at 30% rather than `--border`, which nearly vanishes on the dark page; a line
 * carries no text, so the alpha is allowed (ui-tokens: no translucent fill under text).
 */
const LINE = "bg-muted-foreground/30";

/** A screen reader's name for the list under a node: whose nodes these are. */
function underLabel(node: OrgChartNode): string {
  return `Under ${node.label}`;
}

type BranchProps = { node: OrgChartNode; onOpen?: (node: OrgChartNode) => void; columns: number };

function Branch({ node, onOpen, columns }: BranchProps) {
  const below = node.children ?? [];
  const tray = isTray(node);
  const press = (target: OrgChartNode) => (onOpen ? () => onOpen(target) : undefined);
  return (
    <div className="flex flex-col items-center">
      <OrgChartNodeView node={node} onOpen={press(node)} />
      {below.length > 0 ? <span aria-hidden className={cn("h-4 w-px", LINE)} /> : null}
      {tray ? (
        // A recessed track on the sidebar tone, as many nodes across as the chart's box suits (`trayColumns`): 24px
        // corners around 12px nodes over 12px of padding (concentric radii, ui-tokens), and 8px between the nodes, so no
        // face touches the edge of the track.
        <ul
          aria-label={underLabel(node)}
          data-org-chart-tray={columns}
          className="flex flex-wrap justify-center gap-2 rounded-3xl bg-sidebar p-3"
          style={{ width: traySize(below.length, columns).width }}
        >
          {below.map((child) => (
            <li key={child.id}>
              <Branch node={child} onOpen={onOpen} columns={columns} />
            </li>
          ))}
        </ul>
      ) : below.length > 0 ? (
        <ul aria-label={underLabel(node)} className="flex">
          {below.map((child) => (
            <li
              key={child.id}
              className={cn(
                // The stub up from each node, and the bar joining the row: from the first one's centre to the
                // last one's.
                "relative flex flex-col items-center px-2 pt-4",
                "before:absolute before:left-1/2 before:top-0 before:h-4 before:w-px",
                "after:absolute after:left-0 after:right-0 after:top-0 after:h-px",
                "first:after:left-1/2 last:after:right-1/2 only:after:hidden",
                "before:bg-muted-foreground/30 after:bg-muted-foreground/30",
              )}
            >
              <Branch node={child} onOpen={onOpen} columns={columns} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * The tree: its top row side by side, wrapping, each node with its children beneath it joined by lines. `safe`
 * centring keeps a wide row's left end reachable. The popups' group is the chart's (`OrgChart`).
 */
export function OrgChartTree({
  nodes,
  title,
  onOpen,
  columns = DEFAULT_TRAY_COLUMNS,
}: {
  nodes: readonly OrgChartNode[];
  title: string;
  onOpen?: (node: OrgChartNode) => void;
  /** How many nodes across a tray takes (`org-chart-layout.ts`, `trayColumns`). */
  columns?: number;
}) {
  return (
    <ul aria-label={title} className="flex flex-wrap items-start gap-x-6 gap-y-6 [justify-content:safe_center]">
      {nodes.map((node) => (
        <li key={node.id}>
          <Branch node={node} onOpen={onOpen} columns={columns} />
        </li>
      ))}
    </ul>
  );
}

function Lines({ nodes, onOpen, label }: { nodes: readonly OrgChartNode[]; onOpen?: (node: OrgChartNode) => void; label?: string }) {
  return (
    <ul aria-label={label} className={cn("space-y-1", label && "ml-3 mt-1 border-l-2 border-muted-foreground/20 pl-2")}>
      {nodes.map((node) => (
        <li key={node.id}>
          <OrgChartNodeLine node={node} onOpen={onOpen ? () => onOpen(node) : undefined} />
          {(node.children?.length ?? 0) > 0 ? <Lines nodes={node.children ?? []} onOpen={onOpen} label={underLabel(node)} /> : null}
        </li>
      ))}
    </ul>
  );
}

/** The same tree as indented lines, which a phone's narrow panel draws in place of the tree. */
export function OrgChartLines({ nodes, title, onOpen }: { nodes: readonly OrgChartNode[]; title: string; onOpen?: (node: OrgChartNode) => void }) {
  return (
    <div aria-label={title} role="group" data-org-chart="lines">
      <Lines nodes={nodes} onOpen={onOpen} />
    </div>
  );
}
