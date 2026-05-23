import type { FlowShape } from "@flowdown/types.js";
import { Badge } from "@/components/ui/badge";
import { shapeClass, shapeLabel } from "@/lib/flowShape";

/**
 * Small chip showing a flow's v6 shape (state machine | agent | llm-stepped).
 * Shared by the Library table, the Runs table, the Run detail header and the
 * flow breadcrumbs so the shape reads consistently everywhere.
 */
export function ShapeBadge({
  shape,
  className = "",
}: {
  shape: FlowShape | null | undefined;
  className?: string;
}) {
  return (
    <Badge
      variant="outline"
      className={`${shapeClass(shape)} text-[10px] px-1.5 py-0 font-mono ${className}`}
      title={`Flow shape: ${shapeLabel(shape)}`}
    >
      {shapeLabel(shape)}
    </Badge>
  );
}
