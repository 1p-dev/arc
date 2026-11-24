import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import type { ReactNode } from "react";
import { SPRING_QUICK } from "@/components/ui-cards/components/motion";
import { cn } from "@/lib/utils";

/**
 * The Resources page's table look (the Browser and Top processes tables:
 * uppercase muted heads, hairline row dividers, tabular numbers) for a table
 * that is read again every few seconds. Three rules keep it still under the
 * pointer:
 *
 * - Rows are keyed by their name, so a poll updates each row's cells in place.
 * - The table is `table-fixed` with set column widths, so a number that grows
 *   a digit never re-flows its neighbours.
 * - A row that arrives fades in and one that leaves fades out where it stands;
 *   the rows that stay glide by `layout="position"` (transform only) to their
 *   new place instead of jumping. Under reduced motion every row simply
 *   appears, leaves and moves at once (the OrgRow pattern,
 *   `components/org-popup/OrgMotion.tsx`).
 *
 * Only a name or a long text cell is cut (`truncate`, with its full text in
 * the title); a number never is, so `overflow: hidden` cannot shave its last
 * glyph. The last column keeps 4px at its end because the table's own
 * scroller (`overflow-x-auto`) clips at its edge, and right-aligned text set
 * flush against that edge lost the ink past its last glyph's advance.
 *
 * The presence is the default `sync` mode, not `popLayout`: popLayout lifts a
 * leaving element out with `position: absolute`, which takes a table row out
 * of the table's columns for its fade.
 */

export interface MetricsColumn<T> {
  header: string;
  /** A Tailwind width for the column, or none for the column that takes the rest (the name). */
  width?: string;
  align?: "left" | "right";
  cell: (row: T) => ReactNode;
  /** Full text for a cell that may be cut. */
  title?: (row: T) => string;
  /** The row's name: foreground, medium weight, cut with an ellipsis. */
  primary?: boolean;
  /** A number to read first: foreground rather than muted. */
  strong?: boolean;
}

const ENTER = { opacity: 0 };
const SETTLED = { opacity: 1 };

export function MetricsTable<T>({
  caption,
  columns,
  rows,
  rowKey,
  minWidthClass = "min-w-[560px]",
}: {
  caption: string;
  columns: MetricsColumn<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  minWidthClass?: string;
}) {
  const reduce = useReducedMotion() === true;
  return (
    <div className="overflow-x-auto">
      <table className={cn("w-full table-fixed", minWidthClass)}>
        <caption className="sr-only">{caption}</caption>
        <colgroup>
          {columns.map((column) => (
            <col key={column.header} className={column.width} />
          ))}
        </colgroup>
        <thead>
          <tr className="text-xs uppercase tracking-wider text-muted-foreground">
            {columns.map((column) => (
              <th
                key={column.header}
                scope="col"
                className={cn(
                  "whitespace-nowrap px-3 pb-3 font-medium first:pl-0 last:pr-1",
                  column.align === "right" ? "text-right" : "text-left",
                )}
              >
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <AnimatePresence initial={false}>
            {rows.map((row) => (
              <motion.tr
                key={rowKey(row)}
                data-row={rowKey(row)}
                layout={reduce ? false : "position"}
                initial={reduce ? false : ENTER}
                animate={SETTLED}
                exit={{ opacity: 0, transition: { duration: reduce ? 0 : 0.12, ease: "easeIn" } }}
                transition={reduce ? { duration: 0 } : { ...SPRING_QUICK, opacity: { duration: 0.16 } }}
                className="border-t border-border"
              >
                {columns.map((column) => (
                  <td
                    key={column.header}
                    title={column.title?.(row)}
                    className={cn(
                      "whitespace-nowrap px-3 py-2 text-sm tabular-nums first:pl-0 last:pr-1",
                      (column.primary || column.title) && "truncate",
                      column.align === "right" ? "text-right" : "text-left",
                      column.primary
                        ? "font-medium text-foreground"
                        : column.strong
                          ? "text-foreground"
                          : "text-muted-foreground",
                    )}
                  >
                    {column.cell(row)}
                  </td>
                ))}
              </motion.tr>
            ))}
          </AnimatePresence>
        </tbody>
      </table>
    </div>
  );
}
