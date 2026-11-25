import { ChevronsUp, Network } from "lucide-react";

import { NamePopup, NamePopupText } from "@/components/name-popup";
import { cn } from "@/lib/utils";
import { WARNING_TEXT } from "@/components/warning-text";
import type { OrgChartNode } from "./types";

/** A "more" node's number: "+17", and "+999+" past what fits in the face. None for a group that closes (count 0). */
function moreCount(count: number | undefined): string | null {
  if (count === undefined || !Number.isFinite(count) || count <= 0) return null;
  return count > 999 ? "+999+" : `+${Math.floor(count)}`;
}

/**
 * The face a node wears. A person or chat: its own face, its icon, or its name's first letter, in a circle (a circle
 * stays a circle: the shared squircle corners do not reach it, `[corner-shape:round]`, dev-skills/ui-surfaces). A
 * division: a division mark in a squircle, so a division never reads as one more person. A "more" group: its count in
 * a dashed circle. A badge sits on the face's corner, outside its clip.
 */
function NodeFace({ node, className, small = false }: { node: OrgChartNode; className: string; small?: boolean }) {
  const Icon = node.kind === "division" ? (node.icon ?? Network) : node.icon;
  const shape =
    node.kind === "division"
      ? "rounded-xl bg-accent text-accent-foreground"
      : node.kind === "more"
        ? "rounded-full border border-dashed border-muted-foreground/50 bg-card font-semibold text-foreground [corner-shape:round]"
        : "rounded-full bg-muted text-muted-foreground [corner-shape:round]";
  const inner =
    node.kind === "more"
      ? // A group that closes again ("Show fewer", count 0) points up, back to the group it folds into.
        (moreCount(node.count) ?? <ChevronsUp className="h-1/2 w-1/2" />)
      : node.kind !== "division" && node.face
        ? node.face
        : Icon
          ? <Icon className="h-1/2 w-1/2" />
          : node.label.trim().charAt(0).toUpperCase();
  const badge = node.badge?.trim().slice(0, 4);
  return (
    <span aria-hidden className={cn("relative shrink-0", className)} data-org-chart-face={node.kind ?? "person"}>
      <span
        className={cn(
          "flex h-full w-full items-center justify-center overflow-hidden text-xs font-medium [&>img]:h-full [&>img]:w-full [&>img]:object-cover",
          shape,
        )}
      >
        {inner}
      </span>
      {badge && !small ? (
        <span
          data-org-chart-badge
          className="absolute -bottom-1 -right-1.5 rounded-full border border-border bg-card px-1 text-[9px] font-semibold leading-3 text-foreground [corner-shape:round]"
        >
          {badge}
        </span>
      ) : null}
    </span>
  );
}

export type OrgChartNodeProps = {
  node: OrgChartNode;
  /** A press on the node. Without it the chart is read only and a press shows the node's popup. */
  onOpen?: () => void;
};

/**
 * A node of the chart: a 44px face with the name and the sublabel under it, 112px wide with 8px of room all round, so a
 * face never touches the edge of the group it sits in and a name wraps instead of being cut. A button: a press is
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
        className="flex w-28 flex-col items-center gap-1 rounded-xl p-2 text-center transition-colors duration-150 hover:bg-accent"
      >
        <NodeFace node={node} className="h-11 w-11" />
        {/* The name wraps inside the node, up to three lines, and the line under it up to two, even a name with no
            break in it (an id): it is never cut at the node's edge (Frank, 25 Nov 2026). The popup says the whole of both. */}
        <span className="line-clamp-3 w-full text-xs font-medium leading-4 text-foreground [overflow-wrap:anywhere]">{node.label}</span>
        {node.sublabel ? (
          <span className={cn("line-clamp-2 w-full text-[10px] leading-3 [overflow-wrap:anywhere]", node.warning ? WARNING_TEXT : "text-muted-foreground")}>
            {node.sublabel}
          </span>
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
      <button type="button" data-org-chart-node={node.id} className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-lg px-1 py-1 text-left">
        <NodeFace node={node} className="h-7 w-7" small />
        {/* The name wraps, two lines at most, and the line under it sits beneath: in a side panel a name cut at the box's
            edge told nobody which chat it was (Frank, 25 Nov 2026). */}
        <span className="flex min-w-0 flex-col">
          <span className="line-clamp-2 text-sm leading-5 text-foreground [overflow-wrap:anywhere]">{node.label}</span>
          {node.sublabel ? <span className={cn("truncate text-xs leading-4", node.warning ? WARNING_TEXT : "text-muted-foreground")}>{node.sublabel}</span> : null}
        </span>
      </button>
    </NamePopup>
  );
}
