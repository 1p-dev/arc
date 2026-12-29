import { useId, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { GripVertical, Link2, Minus } from "lucide-react";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { MODEL_ROW_DIVIDER, MODEL_ROW_HOVER_FILL } from "@/components/model-row-surface";
import { ProviderLogo } from "@/components/ProviderLogo";
import { UNAVAILABLE_CONFIG_ROW_CLASSES } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import { BillingChip } from "./BillingChip";
import { ROUTING_COPY } from "./copy";
import { BareRowMenu, RowMenu } from "./RowMenu";
import type { RoutingRow, RoutingRowContext } from "./types";

type Handle = {
  onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerMove: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerUp: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerCancel: (e: React.PointerEvent<HTMLElement>) => void;
  style: CSSProperties;
};

/** A touch target is 44px wherever the pointer is coarse; the drawn control stays compact. */
const ICON_BUTTON =
  "flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 [@media(pointer:coarse)]:size-11";

export interface RoutingRowViewProps {
  row: RoutingRow;
  context: RoutingRowContext;
  line: boolean;
  disabled: boolean;
  compact: boolean;
  /** The row alone in its list: no grip, no rank, nothing to reorder. */
  bare?: boolean;
  /** Part of a surface (`RoutingListProps.flush`): on a phone its controls share one line, a long model name shortened. */
  flush?: boolean;
  /** Between lines on a surface of a card's own colour (`RoutingListProps.flat`). */
  flat?: boolean;
  dragging: boolean;
  dragOffsetY: number;
  /** A line drawn over the row's top or bottom edge: where a dragged row would land. */
  dropLine?: "before" | "after";
  handle: Handle;
  itemProps: Record<string, unknown>;
  header?: ReactNode;
  controls?: ReactNode;
  /** On the status line under the name, after the note and the fix: a test's result. */
  status?: ReactNode;
  footer?: ReactNode;
  /** The page's options for the row (`renderOptions`): drawn in place of the button across the line. */
  options?: ReactNode;
  onGripKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onEarlier: () => void;
  onLater: () => void;
  onAcross: () => void;
  onAcrossFromMenu: () => void;
  /** The grip's menu: opened by a click or tap on the grip that is not a drag, or by Enter or Space on it. */
  menuOpen: boolean;
  onMenuOpenChange: (open: boolean) => void;
  onOpen?: () => void;
  onRemove?: () => void;
  removeLabel: string;
}

/**
 * One row of the routing list, copied from Agent Models' chain row: the grip,
 * the rank, the provider's logo, the name with its account and kind under it,
 * then what a page adds, the billing chip and the buttons. The row never
 * decides anything; a page gives it the facts and the list gives it the moves.
 */
export function RoutingRowView(props: RoutingRowViewProps) {
  const { row, context, line, disabled, compact, dragging, dragOffsetY, dropLine, handle } = props;
  const lower = context.place === "notRoutable";
  const greyed = Boolean(row.fix) || row.muted;
  const open = props.onOpen;
  const gripId = useId();
  // From the second row of a group on, the divider above is the dotted link, not the solid line.
  const inGroup = row.group === "middle" || row.group === "end";
  return (
    <div
      role="listitem"
      data-routing-row={row.id}
      data-place={context.place}
      {...props.itemProps}
      style={dragging ? { transform: `translateY(${dragOffsetY}px)` } : undefined}
      className={cn(
        "group relative transition-colors first:rounded-t-2xl last:rounded-b-2xl",
        MODEL_ROW_DIVIDER,
        (props.flush || props.flat) && "border-[hsl(var(--divider))]",
        dragging
          ? "pointer-events-none z-30 rounded-xl bg-card shadow-raised ring-1 ring-border"
          : cn(MODEL_ROW_HOVER_FILL, greyed && UNAVAILABLE_CONFIG_ROW_CLASSES, row.surfaceClassName),
        inGroup && "border-t-0",
      )}
    >
      {dropLine ? (
        <span
          aria-hidden="true"
          data-drop-line={dropLine}
          className={cn("pointer-events-none absolute inset-x-3 z-20 h-0.5 rounded-full bg-primary", dropLine === "before" ? "-top-px" : "-bottom-px")}
        />
      ) : null}
      {props.header ? <div data-row-header>{props.header}</div> : null}
      {inGroup && !dragging ? <GroupLink /> : null}
      <div className={cn("flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3", compact ? "py-2" : "py-2.5")}>
        {/* The grip is the drag source, so the rest of the row stays scrollable on touch. It takes focus for the keyboard.
            A press that is not a drag opens its menu (the list calls `onMenuOpenChange`): the single-pointer way to
            reorder (WCAG 2.2 SC 2.5.7), with no control of its own. */}
        {props.bare ? null : row.locked ? (
          <span className="w-6 shrink-0" aria-hidden="true" />
        ) : (
          <div className="relative -ml-1.5 shrink-0">
            <div
              {...handle}
              id={gripId}
              data-routing-grip={row.id}
              role="button"
              tabIndex={disabled ? -1 : 0}
              aria-disabled={disabled || undefined}
              aria-haspopup="menu"
              aria-expanded={props.menuOpen}
              aria-label={`Reorder ${row.name}, or press for options`}
              aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              title="Drag to reorder, or click for options"
              onKeyDown={(event) => {
                props.onGripKeyDown(event);
                if (disabled || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  props.onMenuOpenChange(true);
                }
              }}
              className="flex h-9 w-7 cursor-grab items-center justify-center rounded-lg text-muted-foreground/50 outline-none transition-colors hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-brand-icon/50 active:cursor-grabbing aria-expanded:bg-accent aria-expanded:text-muted-foreground [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
            >
              <GripVertical className="size-4" aria-hidden="true" />
            </div>
            <RowMenu
              rowId={row.id}
              gripId={gripId}
              place={context.place}
              first={context.index === 0}
              last={context.index === context.count - 1}
              line={line}
              open={props.menuOpen}
              onOpenChange={props.onMenuOpenChange}
              onEarlier={props.onEarlier}
              onLater={props.onLater}
              onAcross={props.onAcrossFromMenu}
              {...(row.menuItems ? { items: row.menuItems } : {})}
            />
          </div>
        )}

        {/* Everything between the grip and the controls opens the row, when a page gives it somewhere to go. */}
        <div
          role={open ? "button" : undefined}
          tabIndex={open ? 0 : undefined}
          aria-label={open ? `${row.name}: details` : undefined}
          onClick={open}
          onKeyDown={
            open
              ? (e) => {
                  if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                    e.preventDefault();
                    open();
                  }
                }
              : undefined
          }
          className={cn(
            "flex min-w-[min(100%,11rem)] flex-1 items-center gap-2.5 rounded-lg outline-none",
            row.accountWraps && "sm:min-w-[min(100%,19rem)]",
            open && "cursor-pointer focus-visible:ring-2 focus-visible:ring-brand-icon/50",
          )}
        >
          {props.bare ? null : (
            <span className={cn("w-4 shrink-0 text-center text-xs font-semibold tabular-nums", context.index === 0 && !lower ? "text-primary" : "text-muted-foreground/50")}>
              {lower ? "" : context.index + 1}
            </span>
          )}
          <ProviderLogo providerId={row.provider} name={row.name} className="size-9 rounded-lg border border-border" />
          <div className="min-w-0 flex-1">
            {row.title ?? (
              <p className={cn("text-sm font-medium text-foreground", row.accountWraps ? "break-words" : "truncate")}>
                {row.name}
              </p>
            )}
            <AccountLine row={row} />
          </div>
        </div>

        <div
          data-row-controls
          className={cn(
            "ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-1.5 gap-y-1",
            props.flush && "max-sm:flex-nowrap max-sm:gap-x-1",
          )}
        >
          {row.badges ? (
            <div data-row-badges className="flex flex-wrap items-center justify-end gap-1.5">
              {row.badges}
            </div>
          ) : null}
          {props.controls}
          <BillingChip phrase={row.billing} />
          {props.options ? (
            props.options
          ) : line && !row.locked ? (
            lower ? (
              <button
                type="button"
                onClick={props.onAcross}
                disabled={disabled}
                aria-label={`${ROUTING_COPY.useAutomatically}: ${row.name}`}
                className="inline-flex h-8 items-center rounded-full bg-muted px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 [@media(pointer:coarse)]:min-h-11"
              >
                {ROUTING_COPY.useAutomatically}
              </button>
            ) : (
              <button
                type="button"
                onClick={props.onAcross}
                disabled={disabled}
                aria-label={`${ROUTING_COPY.stopAutomatically}: ${row.name}`}
                title={ROUTING_COPY.stopAutomatically}
                className={ICON_BUTTON}
              >
                <Minus className="size-4" aria-hidden="true" />
              </button>
            )
          ) : null}
          {props.onRemove && !lower ? (
            <button
              type="button"
              onClick={props.onRemove}
              disabled={disabled}
              aria-label={`${props.removeLabel}: ${row.name}`}
              title={props.removeLabel}
              className={ICON_BUTTON}
            >
              <Minus className="size-4" aria-hidden="true" />
            </button>
          ) : null}
          {(props.bare || row.locked) && row.menuItems && row.menuItems.length > 0 ? (
            <BareRowMenu
              rowId={row.id}
              rowName={row.name}
              disabled={disabled}
              open={props.menuOpen}
              onOpenChange={props.onMenuOpenChange}
              buttonClassName={ICON_BUTTON}
              items={row.menuItems}
            />
          ) : null}
        </div>
      </div>
      {row.note || row.fix || props.status ? (
        <div className={cn("space-y-0.5 pb-2.5 pr-3 text-xs text-muted-foreground", props.bare ? "pl-3" : "pl-[4.5rem]")}>
          {row.note ? <p>{row.note}</p> : null}
          {row.fix ? (
            <p className="flex flex-wrap items-center gap-x-2">
              <span data-row-fix>{row.fix.reason}</span>
              {row.fix.action}
            </p>
          ) : null}
          {props.status ? <div data-row-status>{props.status}</div> : null}
        </div>
      ) : null}
      {props.footer ? <div className={cn("pb-2.5 pr-3", props.bare ? "pl-3" : "pl-[4.5rem]")}>{props.footer}</div> : null}
    </div>
  );
}

/**
 * The account under the name, with its kind. It is cut short where the row is narrow, or wraps where a page asks
 * (`accountWraps`): the lines are balanced and the kind follows the text, so a plan's name stays together with it.
 */
function AccountLine({ row }: { row: RoutingRow }) {
  if (!row.account && !row.accountKind && !row.accountBilling) return null;
  if (row.accountWraps) {
    return (
      <p className="min-w-0 text-balance break-words text-xs text-muted-foreground">
        {row.account}
        <AccountKindLabel kind={row.accountKind} className="ml-1.5 mt-px inline-block align-top" />
        <BillingChip phrase={row.accountBilling} className="ml-1.5 align-top" />
      </p>
    );
  }
  return (
    <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      {row.account ? <span className="truncate">{row.account}</span> : null}
      <AccountKindLabel kind={row.accountKind} />
      <BillingChip phrase={row.accountBilling} />
    </p>
  );
}

/**
 * The link between two rows of a group, drawn at the top of the second: the
 * full-width solid divider is gone there, and in its place a short dotted
 * segment, inset the same amount from both sides, with a small chain link at the
 * horizontal centre of the card. It belongs to the gap between two rows, not to
 * a row: a lifted row (`dragging`) draws none, so it never travels with the
 * row's preview, and it is back between the new neighbours after the drop. The rows of a group read as chained,
 * and the solid divider after the group's last row is what ends it. Muted and
 * thin so it reads as a join and not as a control; it is decoration (the
 * group's header names the group), so it is hidden from assistive technology.
 */
function GroupLink() {
  return (
    <div
      aria-hidden="true"
      data-group-link
      className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-3.5 -translate-y-1/2 items-center px-16 text-muted-foreground/60 max-sm:px-12"
    >
      <span className="flex-1 border-t border-dotted border-muted-foreground/40" />
      <Link2 className="mx-2 size-3.5 shrink-0" strokeWidth={1.75} />
      <span className="flex-1 border-t border-dotted border-muted-foreground/40" />
    </div>
  );
}
