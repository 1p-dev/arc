import { NamePopup, NamePopupText } from "@/components/name-popup";
import { cn } from "@/lib/utils";
import type { OrgChartNode } from "./types";

/** The warning tone a node's words wear when it is flagged, as the project notices' (ui-tokens). */
const WARNING_TEXT = "text-[hsl(var(--tone-warning-fg))]";

/** The face a node wears: its own, its icon, or its name's first letter, in a round box of the size the caller gives. */
function NodeFace({ node, className }: { node: OrgChartNode; className: string }) {
  const Icon = node.icon;
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted text-xs font-medium text-muted-foreground [corner-shape:round] [&>img]:h-full [&>img]:w-full [&>img]:object-cover",
        className,
      )}
    >
      {node.face ?? (Icon ? <Icon className="h-1/2 w-1/2" /> : node.label.trim().charAt(0).toUpperCase())}
    </span>
  );
}

export type OrgChartNodeProps = {
  node: OrgChartNode;
  /** A press on the node. Without it the chart is read only and a press shows the node's popup. */
  onOpen?: () => void;
};

/**
 * A node of the chart: a 44px face with the name and the sublabel under it, about 88px wide. A button: a press is
 * the caller's action (`onOpen`), or, in a read-only chart, shows the node's popup. The popup says the whole name,
 * which the node cuts short, with its detail: the shared name popup, under the chart's group, so it opens after a
 * short rest, one at a time, and closes on any press, a pan or a scroll.
 */
export function OrgChartNodeView({ node, onOpen }: OrgChartNodeProps) {
  const detail = node.detail ?? node.sublabel;
  return (
    <NamePopup id={node.id} onPress={onOpen} content={<NamePopupText name={node.label} detail={detail} warning={node.warning} />}>
      <button
        type="button"
        data-org-chart-node={node.id}
        className="flex w-[5.5rem] flex-col items-center gap-1 rounded-xl px-1 py-1.5 text-center transition-colors duration-150 hover:bg-accent"
      >
        <NodeFace node={node} className="h-11 w-11" />
        <span className="w-full truncate text-xs font-medium text-foreground">{node.label}</span>
        {node.sublabel ? (
          <span className={cn("w-full truncate text-[10px]", node.warning ? WARNING_TEXT : "text-muted-foreground")}>{node.sublabel}</span>
        ) : null}
      </button>
    </NamePopup>
  );
}

/** The same node as one line of the indented tree a phone draws: the face, the name and the sublabel. */
export function OrgChartNodeLine({ node, onOpen }: OrgChartNodeProps) {
  return (
    <NamePopup
      id={node.id}
      onPress={onOpen}
      content={<NamePopupText name={node.label} detail={node.detail ?? node.sublabel} warning={node.warning} />}
    >
      <button type="button" data-org-chart-node={node.id} className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-lg px-1 text-left">
        <NodeFace node={node} className="h-7 w-7" />
        <span className="min-w-0 truncate text-sm text-foreground">{node.label}</span>
        {node.sublabel ? <span className={cn("shrink-0 text-xs", node.warning ? WARNING_TEXT : "text-muted-foreground")}>· {node.sublabel}</span> : null}
      </button>
    </NamePopup>
  );
}
