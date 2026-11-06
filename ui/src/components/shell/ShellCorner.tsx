/**
 * The floating status corner (private-repo/1p/plans/ui-shell/, rulings 9 and 10, B16 to
 * B22, B31 to B33): the chosen widgets at the page's top right. The readouts
 * share ONE h-8 pill on the raised tier, the icon widgets follow as 32px
 * circles on the same surface, then the 24px chevron opens the menu that
 * adds and removes widgets, as the macOS menu bar does. Everything is opaque
 * bg-card with the inset square backing (ruling 4, B22). The mock
 * (shell-mock.html) is the contract for every size, weight and tone (B32).
 *
 * The bell is always on (B35): fixed at the right end before the chevron,
 * never in the menu, never in the stored layout. The corner contracts away
 * from chat (B33): on "/" and "/chat/*" it shows the full layout and the
 * chevron; on every other page it is the bell alone. The stored layout is not
 * touched by this; it is a display rule.
 *
 * The corner tells the page column how wide it is through --shell-corner-w
 * (on the nearest [data-shell-page-column]), which the search pill's track
 * subtracts from both sides so the two never overlap. A ResizeObserver keeps
 * it current; the first write comes from offsetWidth, which is all jsdom has.
 *
 * At every width and never on Admin (B4); Layout decides that and passes the
 * job stats it already fetches for the resources panel. On a phone (B1 as
 * overturned) the readouts are left out, the pill with them: provider status
 * and resources show as their round controls instead (a readout's
 * `renderRound`), so their panels and alerts stay within reach there (the
 * verify:audit finding A6), and so does jobs while jobs run, with its
 * running count as the circle's badge (B68). The bell-only corner takes no
 * round forms, on a phone or a desktop (B33, B68). Then come the round
 * widgets, the bell and the chevron,
 * each with a finger's reach of about 44px around its mock size, and the
 * popovers keep their phone widths. The phone's lane also holds the open
 * chat's controls (B48); where the corner would reach them, it keeps only the
 * bell and the chevron (usePhoneLaneCornerLean).
 *
 * Provider status leads the row and the menu whatever the stored order
 * (B74): both go through orderCornerWidgets, and the rest keep their order.
 */
import { Check, ChevronDown } from "lucide-react";
import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import OperatorInbox from "@/components/OperatorInbox";
import { useUsageData } from "@/gateway/jobsApi";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { useIsMobile } from "@/hooks/use-mobile";
import { useSystemResources } from "@/monitors/hooks";
import {
  SHOWS_WHILE_ACTIVE_HINT,
  isCornerWidgetDormant,
  orderCornerWidgets,
  type CornerWidget,
  type CornerWidgetContext,
} from "./corner-items";
import { usePhoneLaneCornerLean } from "./phone-lane";
import { CORNER_PILL_CLASS, CORNER_POPUP_PLACEMENT, SEGMENT_ICON_STROKE, ShellTouchReach } from "./corner-segments";
import { PanelsToggle } from "@/components/panels/PanelsToggle";
import { CornerSearchButton } from "./CornerSearchButton";
import { usePanelsOpen } from "@/lib/panels-open-store";
import { isFullCornerRoute, useCornerWidgets, useShellCorner } from "./useShellCorner";

/** The corner's inset from the page column's right edge (Layout's `right-3`). */
export const SHELL_CORNER_INSET_PX = 12;
/** The token figure is a day total from indexed rollups; a minute is plenty. */
const TOKENS_POLL_MS = 60_000;
/**
 * The 24px chevron sits centred in the 32px row, 4px above the row's bottom
 * edge. The menu's nub hangs 8px below the row, as every popup from the
 * floating row does (the mock's .menu: top = control height + 8px;
 * CORNER_POPUP_PLACEMENT), so its offset from the chevron is 4px more.
 */
const CHEVRON_ROW_INSET_PX = (32 - 24) / 2;

/** YYYY-MM-DD in the operator's own clock, the form usage.summary takes. */
function localDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export interface ShellCornerProps {
  activeJobs: number;
  scheduledTasks: number;
  /** Opens search; absent where the page has the launcher pill (B6, B75). */
  onSearch?: () => void;
}

export function ShellCorner({ activeJobs, scheduledTasks, onSearch }: ShellCornerProps) {
  const { pathname } = useLocation();
  // Tabs open beside the chat shrink the corner to the bell (private-repo/1p/plans/panels/ ruling 9).
  const panelsOpen = usePanelsOpen();
  const full = isFullCornerRoute(pathname) && !panelsOpen;
  // Below md the readouts stay unmounted, so a phone fetches nothing for them.
  const isMobile = useIsMobile();
  const showReadouts = full && !isMobile;
  const widgets = useCornerWidgets();
  const { items, enabled, toggle, reset } = useShellCorner();
  const rootRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  // The readouts' sources. The resources monitor is the shared singleton the
  // chip already runs; today's token total is fetched only while its segment
  // shows or the menu is open, where its row previews the figure as the
  // mock's does ("1.2M tok") whether or not it is ticked.
  const { data: resources } = useSystemResources();
  const today = localDateKey(new Date());
  const tokensEnabled = full && ((showReadouts && enabled("tokens")) || menuOpen);
  const { data: usage, refetch: refetchUsage } = useUsageData(today, today, tokensEnabled);
  useVisiblePolling(refetchUsage, tokensEnabled, TOKENS_POLL_MS);

  const snapshot = resources?.available ? resources.snapshot : null;
  const ctx: CornerWidgetContext = {
    agentsRunning: resources?.available ? resources.agentsRunning : null,
    tokensToday: usage?.totals.totalTokens ?? null,
    memory: snapshot
      ? {
          workingSetBytes: snapshot.memory.workingSetBytes,
          percent: snapshot.memory.fraction === null ? null : snapshot.memory.fraction * 100,
        }
      : null,
    activeJobs,
    scheduledTasks,
  };

  // The chosen widgets, provider status first and the rest in their stored
  // order (B74), each kind in its own container. A "whenActive" widget with
  // nothing to say is left out until it has (B43).
  const chosen = orderCornerWidgets(
    items
      .map((key) => widgets.find((widget) => widget.key === key))
      .filter((widget): widget is CornerWidget => widget !== undefined && !isCornerWidgetDormant(widget, ctx)),
  );
  const readouts = showReadouts ? chosen.filter((widget) => widget.kind === "readout") : [];
  // On a phone the pill is left out; a readout with a round form shows that
  // instead, ahead of the icon widgets as the pill is on the desktop.
  const allRounds = full && isMobile ? chosen.filter((widget) => widget.kind === "readout" && widget.renderRound) : [];
  const allIcons = full ? chosen.filter((widget) => widget.kind === "icon") : [];
  // In the phone's lane the chat's controls keep their pill; where the corner
  // would reach them it keeps only the bell and the chevron (B48, phone-lane).
  const lean = usePhoneLaneCornerLean(rootRef, [...allRounds, ...allIcons].map((widget) => widget.key).join(" "));
  const rounds = lean ? [] : allRounds;
  const icons = lean ? [] : allIcons;

  useLayoutEffect(() => {
    const root = rootRef.current;
    const column = root?.closest<HTMLElement>("[data-shell-page-column]");
    if (!root || !column) return;
    const apply = () => {
      column.style.setProperty("--shell-corner-w", `${Math.ceil(root.offsetWidth) + SHELL_CORNER_INSET_PX}px`);
    };
    apply();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(apply);
    observer?.observe(root);
    return () => {
      observer?.disconnect();
      column.style.removeProperty("--shell-corner-w");
    };
  }, []);

  return (
    <div
      ref={rootRef}
      data-shell-corner-root
      data-shell-corner-mode={full ? "full" : "bell"}
      data-shell-corner-lean={lean ? "" : undefined}
      // The round widgets and the chevron are circles, so they opt out of the
      // global squircle as the mock's .round does (dev-skills/ui-surfaces);
      // .shell-float rounds the surfaced ones, and this the bare chevron.
      className="pointer-events-auto flex items-center gap-2 overflow-visible"
    >
      {/* Search leads the row on a desktop (B75); the phone keeps it in the drawer's title row. */}
      {onSearch && !isMobile ? <CornerSearchButton onOpen={onSearch} /> : null}
      {readouts.length > 0 ? (
        // One pill for every readout; hidden while none of them has a figure
        // to show yet, so an empty pill never floats on its own.
        <div data-shell-corner-pill className={CORNER_PILL_CLASS}>
          {readouts.map((widget) => (
            <Fragment key={widget.key}>{widget.render(ctx)}</Fragment>
          ))}
        </div>
      ) : null}
      {rounds.map((widget) => (
        <Fragment key={widget.key}>{widget.renderRound?.(ctx)}</Fragment>
      ))}
      {icons.map((widget) => (
        <Fragment key={widget.key}>{widget.render(ctx)}</Fragment>
      ))}
      {/* The bell, always, at the right end (B35). */}
      <OperatorInbox />
      {full ? (
        <DropdownMenu onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            {/* The mock's .round.chevron: 24px, muted, no surface and no
                shadow, the hover tone under the pointer, the active tone
                while its menu is open. */}
            <button
              type="button"
              data-shell-corner-chevron
              title="Choose what shows here"
              aria-label="Choose what shows here"
              className="relative flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground data-[state=open]:bg-sidebar-primary data-[state=open]:text-foreground"
            >
              <ChevronDown className="h-4 w-4" strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
              {/* Reaches 10px up, down and out to the right, but only 4px
                  towards the bell, whose own reach takes that gap. */}
              <ShellTouchReach className="-bottom-2.5 -left-1 -right-2.5 -top-2.5" />
            </button>
          </DropdownMenuTrigger>
          {/* The mock's .menu: 248px, 14px corners, 6px padding, the floating
              tier, no border, 8px below the row, with the corner's nub
              pointing at the chevron and all four corners round (B45). Its
              text runs at the mock's 1.45 line height; the mock's buttons
              (Reset and the rows) keep the browser's normal tracking. */}
          <DropdownMenuContent
            {...CORNER_POPUP_PLACEMENT}
            sideOffset={CORNER_POPUP_PLACEMENT.sideOffset + CHEVRON_ROW_INSET_PX}
            data-shell-corner=""
            className="w-[248px] rounded-[14px] border-0 bg-popover p-1.5 shadow-floating"
          >
            <div className="flex items-baseline justify-between px-2.5 pb-1.5 pt-2">
              <span className="text-sm font-semibold leading-[1.45] text-foreground">Show in this corner</span>
              {/* A menu item rather than a plain button, so the keyboard reaches
                  it inside the menu; preventDefault keeps the menu open. The
                  mock's Reset is bare text: muted, foreground under the pointer. */}
              <DropdownMenuItem
                onSelect={(event) => {
                  event.preventDefault();
                  reset();
                }}
                className="h-auto rounded-none px-0 py-0 text-xs tracking-normal text-muted-foreground focus:bg-transparent focus:text-foreground"
              >
                Reset
              </DropdownMenuItem>
            </div>
            {orderCornerWidgets(widgets).map((widget) => {
              const Icon = widget.icon;
              // A "whenActive" widget at rest says so in place of its preview
              // (B43), ticked or not, so a corner without it explains itself.
              // The hint runs under the label inside the 34px row: beside it,
              // "Running agents" would be cut short in the 248px menu.
              const dormant = isCornerWidgetDormant(widget, ctx);
              const preview = dormant ? null : (widget.preview?.(ctx) ?? null);
              return (
                // The mock's .menu-item: 34px, 9px corners, a 10px gap, the
                // hover tone. shadcn's own indicator is hidden; the tick box
                // is the mock's, driven by the item's checked state.
                <DropdownMenuCheckboxItem
                  key={widget.key}
                  checked={enabled(widget.key)}
                  onCheckedChange={() => toggle(widget.key)}
                  onSelect={(event) => event.preventDefault()}
                  data-shell-corner-menu-item={widget.key}
                  className="group h-[34px] gap-2.5 rounded-[9px] px-2 py-0 text-sm tracking-normal [&>span:first-child]:hidden"
                >
                  {/* The mock's .tick: its unticked border is the Hairline. */}
                  <span
                    aria-hidden="true"
                    data-shell-corner-tick
                    className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] border-[1.5px] border-input text-primary-foreground group-data-[state=checked]:border-primary group-data-[state=checked]:bg-primary"
                  >
                    <Check className="invisible h-[11px] w-[11px] group-data-[state=checked]:visible" strokeWidth={2.5} />
                  </span>
                  <Icon className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
                  {dormant ? (
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate leading-4">{widget.label}</span>
                      <span data-shell-corner-menu-hint className="truncate text-[11px] leading-[13px] text-muted-foreground">
                        {SHOWS_WHILE_ACTIVE_HINT}
                      </span>
                    </span>
                  ) : (
                    <span className="min-w-0 flex-1 truncate">{widget.label}</span>
                  )}
                  {preview ? (
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{preview}</span>
                  ) : null}
                </DropdownMenuCheckboxItem>
              );
            })}
            <p className="mt-1 border-t border-input px-2.5 pb-1.5 pt-2 text-[11px] leading-[1.45] text-muted-foreground">
              Pick what you want to glance at. Everything else stays one click away under the bell or in Admin.
            </p>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {/* The tabs' toggle, at the very top right in every state: the mirror of the sidebar icon at the top left
          (private-repo/1p/plans/panels/ ruling 31). Drawn only while the chat on screen has something for it to do. */}
      <PanelsToggle />
    </div>
  );
}

export default ShellCorner;
