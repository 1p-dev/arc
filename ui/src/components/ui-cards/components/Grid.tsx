/**
 * Grid: columns come from the container, not the viewport. Cells are at least
 * 180 px wide and the grid fills as many as fit; `columns` is the most it may
 * use. Under 420 px of container width everything stacks in one column, the
 * phone rule from the demo reviews. A Card directly in a Grid is a tile
 * (Card.tsx): tiles keep two to a row on a phone and up to four on a wide
 * reply (the demo's stat tiles), their figure strong.
 */
import type { CSSProperties } from "react";
import { GridCells } from "./Card";
import { weightStyle, type ComponentProps } from "./types";

export interface GridProps {
  /** The most columns the container may use. */
  columns?: number;
}

const MIN_CELL = 180;
const GAP = 10;

export default function Grid({ children, columns, accessibility, weight, density }: ComponentProps<GridProps>) {
  const max = typeof columns === "number" && Number.isFinite(columns) && columns >= 1 ? Math.floor(columns) : undefined;
  const style: Record<string, string | number | undefined> = { ...weightStyle(weight) };
  if (max) {
    // A cell is never narrower than MIN_CELL, and never narrower than a `max`-way split, so the grid caps at `max` columns.
    style["--uc-grid-min"] = `max(${MIN_CELL}px, calc((100% - ${(max - 1) * GAP}px) / ${max}))`;
  }
  return (
    <div
      className="uc-grid" data-view="Grid"
      data-density={density}
      data-columns={max}
      style={style as CSSProperties}
      aria-label={accessibility?.label}
      role={accessibility?.label ? "group" : undefined}
    >
      <GridCells>{children}</GridCells>
    </div>
  );
}
