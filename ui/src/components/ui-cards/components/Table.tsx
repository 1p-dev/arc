/**
 * Table (DECISIONS 86): records with a figure per column (standings, scores, timetables by row, statements), never
 * prose. A short heading per column and a row per record, drawn to the demo's compare table (`.cmp`: 13 px cells, 9 px
 * over and under each hairline, the head muted with no rule above it), its edges flush with the reply's text.
 *
 * The canon's `readTable` is the one reading, shared with the channels: each cell's text, its pill's tone and its
 * mark, which columns are figures (drawn in tabular figures and to the end unless the column says otherwise) and
 * which columns name a row. Every row it is given is drawn; the gate refuses a list past the cap, nothing cuts here.
 *
 * Widths: the columns are as wide as their widest cell and never wrap, but one: a column marked `width: "fill"` takes
 * the room left and wraps its text (a team's or a payee's name), else the column of the longest text does.
 *
 * On a phone, when the columns do not fit (measured: the table wider than its room), each row becomes a labelled
 * block, as the webchat skill's table rule says of a narrow pane: the row's name (its first text column, with any
 * figures before it, "1 Arsenal") on its own line, then every other cell after its heading, an empty cell left out.
 * The markup stays the table, with its roles written out so a screen reader keeps reading rows and columns when the
 * stacked rules turn it into blocks; the heading row is then for the reader only. A table with room again returns to
 * columns. Nothing animates: the switch is a layout on a width change, so reduced motion has nothing to stop.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { readTable, type TableCell } from "../host/canon";
import Badge from "./Badge";
import Mark from "./Mark";
import { toneOf, weightStyle, type ComponentProps } from "./types";

export interface TableColumnProp {
  label: string;
  key: string;
  align?: "start" | "end" | "center";
  width?: "auto" | "fill";
}

export interface TableProps {
  columns: TableColumnProp[];
  /** The rows, resolved by the host when bound: a record per row, a cell under each column's key. */
  rows: Array<Record<string, unknown>>;
  caption?: string;
}

/** The column that takes the room left when none says so: the one holding the longest text, figures never. */
function fillColumn(table: ReturnType<typeof readTable>): number {
  let best = -1;
  let longest = 0;
  table.columns.forEach((_column, index) => {
    const cells = table.rows.map((row) => row[index]).filter((cell): cell is TableCell => cell !== null);
    if (cells.length === 0 || cells.every((cell) => cell.numeric)) return;
    const length = Math.max(...cells.map((cell) => cell.text.length));
    if (length > longest) {
      longest = length;
      best = index;
    }
  });
  return best;
}

export default function Table({ columns, rows, caption, accessibility, weight, id, onAction, readOnly, density, live }: ComponentProps<TableProps>) {
  const table = readTable(columns, rows);
  const content = JSON.stringify(table);
  const wrap = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLTableElement>(null);
  // The table's width when it last overflowed its room: the room it needs before it may draw as columns again.
  const need = useRef(0);
  // Stacked for this content only: new rows or columns are measured as columns first.
  const [stackedFor, setStackedFor] = useState<string | null>(null);
  const stacked = stackedFor === content;

  useLayoutEffect(() => {
    const box = wrap.current;
    const el = grid.current;
    if (!box || !el) return;
    const measure = (sync: boolean) => {
      const room = box.clientWidth;
      if (room <= 0) return;
      const set = (next: string | null) => (sync ? flushSync(() => setStackedFor(next)) : setStackedFor(next));
      if (box.getAttribute("data-layout") !== "stacked") {
        const width = el.offsetWidth;
        if (width > room + 0.5) {
          need.current = width;
          set(content);
        }
      } else if (room >= need.current) {
        set(null);
      }
    };
    measure(false);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure(true));
    observer.observe(box);
    return () => observer.disconnect();
  }, [content]);

  if (table.columns.length === 0 || table.rows.length === 0) return null;
  const marked = table.columns.findIndex((column) => column.fill);
  const fill = marked === -1 ? fillColumn(table) : -1;
  const host = { id, onAction, readOnly, density, live };
  const cellAttributes = (index: number) => ({
    "data-align": table.columns[index].align === "start" ? undefined : table.columns[index].align,
    "data-fill": table.columns[index].fill || index === fill ? "true" : undefined,
  });
  const text = typeof caption === "string" ? caption.trim() : "";

  return (
    <div ref={wrap} className="uc-table" data-view="Table" data-layout={stacked ? "stacked" : undefined} style={weightStyle(weight)}>
      <table ref={grid} role="table" aria-label={accessibility?.label} title={accessibility?.description}>
        {text ? <caption>{text}</caption> : null}
        <thead role="rowgroup" className={stacked ? "uc-sr" : undefined}>
          <tr role="row">
            {table.columns.map((column, index) => (
              <th key={`${index}:${column.key}`} role="columnheader" scope="col" {...cellAttributes(index)}>
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">
          {table.rows.map((row, rowIndex) => (
            <tr key={rowIndex} role="row">
              {row.map((cell, index) => (
                <td
                  key={`${index}:${table.columns[index].key}`}
                  role="cell"
                  {...cellAttributes(index)}
                  data-lead={index <= table.lead ? "true" : undefined}
                  data-empty={cell === null ? "true" : undefined}
                >
                  {stacked && index > table.lead && cell !== null ? (
                    <span className="uc-table-label" aria-hidden="true">
                      {table.columns[index].label}
                    </span>
                  ) : null}
                  {cell === null ? null : <CellValue cell={cell} host={host} />}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A cell's content: its mark, then its text, as a pill in its tone when it has one, figures in tabular figures. */
function CellValue({ cell, host }: { cell: TableCell; host: Pick<ComponentProps<object>, "id" | "onAction" | "readOnly" | "density" | "live"> }) {
  const value = cell.tone ? (
    <Badge {...host} label={cell.text} tone={toneOf(cell.tone)} />
  ) : cell.text ? (
    <span className={cell.numeric ? "uc-tnum" : undefined}>{cell.text}</span>
  ) : null;
  if (!cell.mark) return value;
  return (
    <span className="uc-table-value">
      <Mark {...host} code={cell.mark} />
      {value}
    </span>
  );
}
