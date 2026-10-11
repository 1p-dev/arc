/**
 * Grid: columns come from the container, not the viewport. Cells are at least
 * the floor wide (180 px; 140 px for tiles) and the grid fills as many as fit;
 * `columns` is the most it may use, so an agent's `columns: 2` is two to a row
 * on a wide reply. Under 420 px of container width a grid stacks in one column,
 * the phone rule from the demo reviews, except a grid of tiles (a Card directly
 * in a Grid, Card.tsx), which stays two-up while a cell keeps its floor. A stat
 * tile, the figure the progress, figures and method-card recipes draw (its name on an
 * overline first), keeps the demo's rule instead: up to four to a row on a wide
 * reply and two on a phone, its figure strong (styles/components.css). A cell
 * with one link opens it from anywhere on it (DECISIONS 90, row-link.ts).
 */
import type { CSSProperties } from "react";
import { Listing } from "./Card";
import { useRowLinks } from "./row-link";
import { weightStyle, type ComponentProps } from "./types";

export interface GridProps {
  /** The most columns the container may use. */
  columns?: number;
}

const GAP = 10;

export default function Grid({ children, columns, accessibility, weight, density }: ComponentProps<GridProps>) {
  const max = typeof columns === "number" && Number.isFinite(columns) && columns >= 1 ? Math.floor(columns) : undefined;
  const style: Record<string, string | number | undefined> = { ...weightStyle(weight) };
  const links = useRowLinks();
  if (max) {
    // A cell is never narrower than the floor, and never narrower than a `max`-way split, so the grid caps at `max` columns.
    style["--uc-grid-min"] = `max(var(--uc-grid-floor), calc((100% - ${(max - 1) * GAP}px) / ${max}))`;
  }
  return (
    <div
      {...links}
      className="uc-grid" data-view="Grid"
      data-density={density}
      data-columns={max}
      style={style as CSSProperties}
      aria-label={accessibility?.label}
      role={accessibility?.label ? "group" : undefined}
    >
      <Listing as="grid">{children}</Listing>
    </div>
  );
}
