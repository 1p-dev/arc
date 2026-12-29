import { useCallback, useId, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { useReorderDrag, type ReorderDrop } from "@/hooks/useReorderDrag";
import { moveRoutingRow, normaliseRows, rowsIn } from "@/lib/routableListMove";
import { cn } from "@/lib/utils";
import { moveAnnouncement, ROUTING_COPY } from "./copy";
import { RoutingRowView } from "./RoutingRowView";
import type { RoutingListProps, RoutingMove, RoutingPlace, RoutingRow } from "./types";

/** No overflow clip: a lifted row crosses from one list to the other, and the rows round their own ends. */
const LIST_SURFACE = "relative rounded-2xl bg-card shadow-surface";
/** On a surface that already holds it, the rows stand between two hairlines. */
const LIST_FLUSH = "relative border-y border-[hsl(var(--divider))]";

/**
 * Partition rows into visual card segments at linked-group and `cardKey`
 * boundaries: each multi-row group (`row.group === "start"..."end"`) gets its
 * own surface card, and each contiguous run of ungrouped rows sharing the same
 * `cardKey` (including `undefined`) gets its own standalone surface card
 * between them. Order and indices stay identical to the flat list.
 */
function partitionGroupCards(
  items: RoutingRow[],
): Array<{ isGroup: boolean; cardKey: string | undefined; rows: Array<{ row: RoutingRow; index: number }> }> {
  const segments: Array<{
    isGroup: boolean;
    cardKey: string | undefined;
    rows: Array<{ row: RoutingRow; index: number }>;
  }> = [];
  let current: {
    isGroup: boolean;
    cardKey: string | undefined;
    rows: Array<{ row: RoutingRow; index: number }>;
  } | null = null;
  for (let index = 0; index < items.length; index += 1) {
    const row = items[index];
    const isGroupStart = row.group === "start";
    const isGroupMember = Boolean(row.group);
    const cardKeyChanged = !isGroupMember && current !== null && !current.isGroup && current.cardKey !== row.cardKey;
    if (!current || isGroupStart || (current.isGroup && !isGroupMember) || cardKeyChanged) {
      current = { isGroup: isGroupMember, cardKey: isGroupMember ? undefined : row.cardKey, rows: [] };
      segments.push(current);
    }
    current.rows.push({ row, index });
  }
  return segments;
}

/**
 * The one list every routing page draws (section 05, "A kind's page"): the
 * rows used automatically, in order, then the line, then the rows used only
 * when picked. It is drawn from ONE set of rows, each with its place, so a row
 * cannot be in both, and a move moves.
 *
 * - The grip drags (Pointer Events; only the grip takes the gesture, so the
 *   page still scrolls on a phone). The whole of each list is a place to drop.
 * - A button on each row crosses the line. The keyboard moves a focused grip
 *   with Alt and the arrow keys, across the line too, and a click or tap on the
 *   grip that is not a drag (or Enter or Space on it) opens a small menu that
 *   does the same for anyone who does not drag. There are no arrow buttons and
 *   no menu button: the grip is the one control.
 * - The component is controlled and writes nothing: `onChange` hands back the
 *   whole set after a move and the page decides (asking first when a row can
 *   bill, writing, or dropping the move).
 * - Below the line there is no order: nothing there is picked by itself, so the
 *   runtime keeps no order for it (the kind resolver lists it by the switches,
 *   and `routing.kind.order.set` holds the upper order only). A row below the
 *   line only crosses it: its menu has no earlier or later, Alt and Up take it
 *   across, and a drag inside the lower list moves nothing.
 */
export function RoutingList(props: RoutingListProps) {
  const {
    rows: given,
    onChange,
    line = true,
    disabled = false,
    loading = false,
    compact = false,
    ordered = true,
    flush = false,
    flat = false,
    onOpen,
    onRemove,
    removeLabel = "Remove from order",
  } = props;
  const rows = useMemo(() => normaliseRows(given), [given]);
  const upper = useMemo(() => rowsIn(rows, "routable"), [rows]);
  const lower = useMemo(() => (line ? rowsIn(rows, "notRoutable") : []), [rows, line]);
  // One row, no line, no other list: nothing to order, so none of the ordering chrome is drawn.
  const plain = props.plainWhenAlone === true && !line && rows.length === 1;
  const showSkeleton = useDelayedTrue(loading, LOADER_DELAY_MS);
  const [announcement, setAnnouncement] = useState("");
  const headingId = useId();
  // The row whose grip menu is open. Held here, with the moves, because a tap is told apart from a drag by the drag hook.
  const [menuRowId, setMenuRowId] = useState<string | null>(null);

  // One drag over both places. Slots in reading order: the upper rows, then the lower ones.
  const slotOf = useCallback((place: RoutingPlace, index: number) => (place === "routable" ? index : upper.length + index), [upper.length]);
  const bySlot = useMemo(() => [...upper, ...lower], [upper, lower]);

  const commit = useCallback(
    (row: RoutingRow, to: { place: RoutingPlace; index: number }, via: RoutingMove["via"]) => {
      // The lower list has no order to change (see above): a move inside it is no move.
      if (line && row.place === "notRoutable" && to.place === "notRoutable") return;
      const from = { place: row.place, index: rowsIn(rows, row.place).indexOf(row) };
      const next = moveRoutingRow(rows, row.id, to) as RoutingRow[];
      if (next === rows) return;
      const landed = rowsIn(next, to.place).findIndex((r) => r.id === row.id);
      setAnnouncement(moveAnnouncement(row.name, to.place, landed + 1, rowsIn(next, to.place).length));
      onChange(next, {
        kind: from.place === to.place ? "reorder" : "across",
        id: row.id,
        from,
        to: { place: to.place, index: landed },
        via,
      });
    },
    [rows, onChange, line],
  );

  const reorder = useReorderDrag(
    () => undefined,
    (fromSlot: number, drop: ReorderDrop) => {
      const row = bySlot[fromSlot];
      if (!row) return;
      const zone = drop.zone as RoutingPlace;
      commit(row, { place: zone, index: drop.index }, "drag");
    },
    // A press on a grip that never passed the drag threshold opens that row's menu.
    (slot: number) => {
      const row = bySlot[slot];
      if (row && !disabled) setMenuRowId(row.id);
    },
  );

  // A page's own place to drop on: it hears where a dragged row is, and a release it takes moves nothing here.
  const handleFor = (slot: number, row: RoutingRow): ReturnType<typeof reorder.handleProps> => {
    const handle = reorder.handleProps(slot);
    if (!props.onDragMove && !props.onDragRelease) return handle;
    return {
      ...handle,
      onPointerMove: (event) => {
        handle.onPointerMove(event);
        if (reorder.activeIndex === slot) props.onDragMove?.(row, { x: event.clientX, y: event.clientY });
      },
      onPointerUp: (event) => {
        const dragging = reorder.activeIndex === slot;
        props.onDragMove?.(row, null);
        if (dragging && props.onDragRelease?.(row, { x: event.clientX, y: event.clientY })) handle.onPointerCancel(event);
        else handle.onPointerUp(event);
      },
      onPointerCancel: (event) => {
        props.onDragMove?.(row, null);
        handle.onPointerCancel(event);
      },
    };
  };

  const across = (row: RoutingRow, via: RoutingMove["via"]) =>
    commit(row, { place: row.place === "routable" ? "notRoutable" : "routable", index: row.place === "routable" ? 0 : Number.MAX_SAFE_INTEGER }, via);

  // Alt with Up or Down on a focused grip. At the edge of a place the move goes on across the line.
  const onGripKeyDown = (event: KeyboardEvent<HTMLElement>, row: RoutingRow, index: number, count: number) => {
    if (disabled || !event.altKey) return;
    const up = event.key === "ArrowUp";
    if (!up && event.key !== "ArrowDown") return;
    event.preventDefault();
    // Below the line there is no order: Up crosses the line from any row there, and Down does nothing.
    if (line && row.place === "notRoutable") {
      if (up) commit(row, { place: "routable", index: Number.MAX_SAFE_INTEGER }, "keyboard");
      return;
    }
    if (up && index > 0) commit(row, { place: row.place, index: index - 1 }, "keyboard");
    else if (!up && index < count - 1) commit(row, { place: row.place, index: index + 1 }, "keyboard");
    else if (line && up && row.place === "notRoutable") commit(row, { place: "routable", index: Number.MAX_SAFE_INTEGER }, "keyboard");
    else if (line && !up && row.place === "routable") commit(row, { place: "notRoutable", index: 0 }, "keyboard");
  };

  const section = (place: RoutingPlace, items: RoutingRow[], given: ReactNode, givenHint: ReactNode, empty: ReactNode, action?: ReactNode) => {
    const heading = plain ? undefined : given;
    const hint = plain ? undefined : givenHint;
    const id = `${headingId}-${place}`;
    const target = reorder.activeIndex !== null && reorder.drop?.zone === place;
    // The dragged row is not counted in the drop's index, so the line is found by walking the rest.
    const rest = items.filter((_, index) => reorder.activeIndex !== slotOf(place, index));
    let seen = 0;
    const dropIndex = target && reorder.drop ? reorder.drop.index : undefined;
    return (
      <section key={place} aria-labelledby={heading ? id : undefined} data-list={place} className="space-y-2">
        {heading || hint || action ? (
          <div className={cn("flex items-end justify-between gap-3", flush && "px-5")}>
            <div className="min-w-0">
              {heading ? (
                <h3 className="flex items-baseline gap-2 text-sm font-semibold text-foreground">
                  <span id={id}>{heading}</span>
                  {flush ? null : (
                    <span className="text-xs font-normal tabular-nums text-muted-foreground" data-list-count>
                      {items.length}
                    </span>
                  )}
                </h3>
              ) : null}
              {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
            </div>
            {action}
          </div>
        ) : null}
        <div
          {...reorder.zoneProps(place)}
          className={cn(!flush && !flat && "rounded-2xl", "transition-shadow", target && "ring-2 ring-primary/40")}
        >
          {items.length === 0 ? (
            <div
              data-empty-list={place}
              className={cn(
                "flex items-center justify-center px-4 py-6 text-center text-sm text-muted-foreground transition-colors",
                // On a surface that already holds it, the words stand between the list's two lines.
                flush ? "border-y" : flat ? "min-h-28 border-y" : "min-h-28 rounded-2xl border border-dashed",
                target
                  ? "border-primary/60 bg-[color-mix(in_srgb,hsl(var(--primary))_7%,hsl(var(--card)))] text-foreground"
                  : flush || flat
                    ? "border-[hsl(var(--divider))]"
                    : "border-muted-foreground/40",
              )}
            >
              {target ? (place === "notRoutable" ? ROUTING_COPY.dropHere : ROUTING_COPY.dropHereAutomatic) : empty}
            </div>
          ) : (() => {
              const renderRow = (row: RoutingRow, index: number) => {
                const slot = slotOf(place, index);
                const dragging = reorder.activeIndex === slot;
                let dropLine: "before" | "after" | undefined;
                if (!dragging) {
                  if (target && dropIndex === seen) dropLine = "before";
                  else if (target && row === rest[rest.length - 1] && dropIndex === rest.length) dropLine = "after";
                  seen += 1;
                }
                const context = { place, index, count: items.length };
                return (
                  <RoutingRowView
                    key={row.id}
                    row={row}
                    context={context}
                    line={line}
                    disabled={disabled}
                    compact={compact}
                    bare={plain || !ordered}
                    flush={flush}
                    flat={flat}
                    dragging={dragging}
                    dragOffsetY={reorder.dragOffsetY}
                    dropLine={dropLine}
                    handle={handleFor(slot, row)}
                    itemProps={reorder.itemProps(slot)}
                    header={props.renderHeader?.(row, context)}
                    controls={props.renderControls?.(row, context)}
                    status={props.renderStatus?.(row, context)}
                    footer={props.renderFooter?.(row, context)}
                    options={props.renderOptions?.(row, context, { across: () => across(row, "menu") })}
                    onGripKeyDown={(e) => onGripKeyDown(e, row, index, items.length)}
                    onEarlier={() => commit(row, { place, index: Math.max(0, index - 1) }, "menu")}
                    onLater={() => commit(row, { place, index: Math.min(items.length - 1, index + 1) }, "menu")}
                    onAcross={() => across(row, "button")}
                    onAcrossFromMenu={() => across(row, "menu")}
                    menuOpen={menuRowId === row.id}
                    onMenuOpenChange={(next) => setMenuRowId(next ? row.id : null)}
                    onOpen={onOpen ? () => onOpen(row) : undefined}
                    onRemove={onRemove ? () => onRemove(row) : undefined}
                    removeLabel={removeLabel}
                  />
                );
              };

              if (props.separateGroupCards) {
                const segments = partitionGroupCards(items);
                return (
                  <div
                    role="list"
                    aria-labelledby={heading ? id : undefined}
                    aria-label={heading ? undefined : props.label}
                    className="space-y-3"
                  >
                    {segments.map((segment) => (
                      <div
                        key={segment.rows[0]?.row.id}
                        role="presentation"
                        data-group-card={segment.isGroup ? "group" : "standalone"}
                        className={LIST_SURFACE}
                      >
                        {segment.rows.map(({ row, index }) => renderRow(row, index))}
                      </div>
                    ))}
                  </div>
                );
              }

              return (
                <div role="list" aria-labelledby={heading ? id : undefined} aria-label={heading ? undefined : props.label} className={flush || flat ? LIST_FLUSH : LIST_SURFACE}>
                  {items.map((row, index) => renderRow(row, index))}
                </div>
              );
            })()}
        </div>
      </section>
    );
  };

  if (loading) {
    // The space is held from the first frame; the skeleton joins after the delay, so a fast load shows nothing.
    return (
      <div aria-busy="true" className="min-h-40 space-y-2">
        {showSkeleton ? (
          <>
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </>
        ) : null}
      </div>
    );
  }

  return (
    <div className={cn("space-y-6", props.className)} aria-label={props.label}>
      {section(
        "routable",
        upper,
        props.automaticHeading ?? (line ? ROUTING_COPY.automaticHeading : undefined),
        props.automaticHint ?? (line ? ROUTING_COPY.automaticHint : undefined),
        props.automaticEmpty ?? ROUTING_COPY.automaticEmpty,
        props.automaticAction,
      )}
      {line
        ? section(
            "notRoutable",
            lower,
            props.pickedHeading ?? ROUTING_COPY.pickedHeading,
            props.pickedHint ?? ROUTING_COPY.pickedHint,
            props.pickedEmpty ?? ROUTING_COPY.pickedEmpty,
          )
        : null}
      {props.footer}
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}
