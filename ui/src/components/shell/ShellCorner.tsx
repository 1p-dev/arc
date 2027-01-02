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
 * It is the bell alone too where the page column has no room for the full
 * corner beside the page's own buttons (corner-room.ts).
 *
 * The corner tells the page column how wide it is through --shell-corner-w
 * (on the nearest [data-shell-page-column]), which the search pill's track
 * subtracts from both sides so the two never overlap. A ResizeObserver keeps
 * it current; the first write comes from offsetWidth, which is all jsdom has.
 *
 * At every width and never on Admin (B4); Layout decides that and passes the
 * job stats it already fetches for the resources panel. On a phone the corner
 * is the bell alone, on every page that has one (private-repo/1p/plans/
 * mobile-shell/, section 04; Frank, 2026-11-15): the chosen readouts are rows
 * in the bell's sheet, one press away, and their alerts turn the bell red
 * (mobile/PhoneCorner). With at most four controls in the phone's top row,
 * nothing measures the row or gives way any more.
 *
 * Provider status leads the row and the menu whatever the stored order
 * (B74): both go through orderCornerWidgets, and the rest keep their order.
 */
import { Check, ChevronDown } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import OperatorInbox from "@/components/OperatorInbox";
import { setCornerPageSlot, useCornerInbox } from "./corner-page-slot";
import { useIsMobile } from "@/hooks/use-mobile";
import { useWindowAtMost } from "@/hooks/useWindowAtMost";
import { sessionKeyFromChatPath } from "@/lib/chat-routes";
import { useLiveTelephoneCall } from "@/lib/telephony-call-store";
import { PhoneCorner } from "@/mobile/PhoneCorner";
import { useSystemResources } from "@/monitors/hooks";
import {
  SHOWS_WHILE_ACTIVE_HINT,
  isCornerWidgetDormant,
  orderCornerWidgets,
  type CornerWidget,
  type CornerWidgetContext,
} from "./corner-items";
import { CORNER_PILL_CLASS, CORNER_POPUP_PLACEMENT, SEGMENT_ICON_STROKE, ShellTouchReach } from "./corner-segments";
import { PanelsToggle } from "@/components/panels/PanelsToggle";
import { CornerSearchButton } from "./CornerSearchButton";
import { CORNER_SUFFIXES_HIDDEN_MAX_PX, fullCornerNeedPx, useCornerFits } from "./corner-room";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { usePresentation } from "@/contexts/PresentationContext";
import { usePanelsOpen } from "@/lib/panels-open-store";
import { SIDEKICK_WINDOW_STATE_EVENT, shellCornerRightInsetPx } from "@/lib/sidekick-desktop-window";
import { isFullCornerRoute, useCornerWidgets, useShellCorner, useTokensToday } from "./useShellCorner";

/** The corner's inset from the page column's right edge (Layout's `right-3`). */
export const SHELL_CORNER_INSET_PX = 12;
/**
 * The 24px chevron sits centred in the 32px row, 4px above the row's bottom
 * edge. The menu's nub hangs 8px below the row, as every popup from the
 * floating row does (the mock's .menu: top = control height + 8px;
 * CORNER_POPUP_PLACEMENT), so its offset from the chevron is 4px more.
 */
const CHEVRON_ROW_INSET_PX = (32 - 24) / 2;

export interface ShellCornerProps {
  activeJobs: number;
  scheduledTasks: number;
  /** Opens search; absent where the page shows the launcher pill (B6, B75). */
  onSearch?: () => void;
}

export function ShellCorner(props: ShellCornerProps) {
  const isMobile = useIsMobile();
  return isMobile ? <PhoneCorner activeJobs={props.activeJobs} scheduledTasks={props.scheduledTasks} /> : <DesktopCorner {...props} />;
}

/** True when the desktop corner actually draws at least one control (excluding an empty page slot). */
const cornerHasContent = (root: HTMLElement) =>
  Array.from(root.children).some((el) => !el.hasAttribute("data-shell-corner-page-slot") || el.childElementCount > 0);

function DesktopCorner({ activeJobs, scheduledTasks, onSearch }: ShellCornerProps) {
  const { pathname } = useLocation();
  const { previewActive } = useSidebarCollapse();
  const desktopWindow = Boolean(usePresentation().desktop);
  const showInbox = useCornerInbox();
  // Tabs open beside the chat shrink the corner (private-repo/1p/plans/panels/ ruling 9).
  // `previewActive` is there from the first render of a chat this browser last saw with tabs.
  const panelsOpen = usePanelsOpen() || previewActive;
  const fullRoute = isFullCornerRoute(pathname);
  const showSearch = Boolean(fullRoute && onSearch);
  const widgets = useCornerWidgets();
  const { items, enabled, toggle, reset } = useShellCorner();
  const picked = items
    .map((key) => widgets.find((widget) => widget.key === key))
    .filter((widget): widget is CornerWidget => widget !== undefined);
  const rootRef = useRef<HTMLDivElement>(null);
  const suffixes = !useWindowAtMost(CORNER_SUFFIXES_HIDDEN_MAX_PX);
  const liveCall = useLiveTelephoneCall(sessionKeyFromChatPath(pathname) ?? undefined) !== null;
  const fits = useCornerFits(rootRef, fullCornerNeedPx(picked, { suffixes, liveCall, hasBell: showInbox }));
  const [menuOpen, setMenuOpen] = useState(false);
  // Its own menu keeps the corner full while it is open: a widget ticked there can ask for more room than there is, and
  // the menu would go from under the pointer that could untick it. The corner gives way when the menu closes.
  const full = fullRoute && !panelsOpen && (fits || menuOpen);
  const showReadouts = full;
  // A menu taken away while open (another page, tabs) never says that it closed.
  useEffect(() => {
    if (!full) setMenuOpen(false);
  }, [full]);

  // The readouts' sources. The resources monitor is the shared singleton the
  // chip already runs; today's token total is fetched only while its segment
  // shows or the menu is open, where its row previews the figure as the
  // mock's does ("1.2M tok") whether or not it is ticked.
  const { data: resources } = useSystemResources();
  const tokensToday = useTokensToday(full && ((showReadouts && enabled("tokens")) || menuOpen));

  const snapshot = resources?.available ? resources.snapshot : null;
  const ctx: CornerWidgetContext = {
    agentsRunning: resources?.available ? resources.agentsRunning : null,
    tokensToday,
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
  const chosen = orderCornerWidgets(picked.filter((widget) => !isCornerWidgetDormant(widget, ctx)));
  const readouts = showReadouts ? chosen.filter((widget) => widget.kind === "readout") : [];
  const icons = full ? chosen.filter((widget) => widget.kind === "icon") : [];

  useLayoutEffect(() => {
    const root = rootRef.current;
    const column = root?.closest<HTMLElement>("[data-shell-page-column]");
    if (!root || !column) return;
    const apply = () => {
      const w = cornerHasContent(root)
        ? Math.ceil(root.offsetWidth) + shellCornerRightInsetPx(SHELL_CORNER_INSET_PX, root.ownerDocument)
        : shellCornerRightInsetPx(0, root.ownerDocument);
      column.style.setProperty("--shell-corner-w", `${w}px`);
    };
    apply();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(apply);
    observer?.observe(root);
    const slot = root.querySelector<HTMLElement>("[data-shell-corner-page-slot]");
    const mutations = typeof MutationObserver === "undefined" ? null : new MutationObserver(apply);
    mutations?.observe(root, { childList: true });
    if (slot) mutations?.observe(slot, { childList: true });
    const win = root.ownerDocument.defaultView;
    win?.addEventListener(SIDEKICK_WINDOW_STATE_EVENT, apply);
    return () => {
      observer?.disconnect();
      mutations?.disconnect();
      win?.removeEventListener(SIDEKICK_WINDOW_STATE_EVENT, apply);
      column.style.removeProperty("--shell-corner-w");
    };
    // Written anew with each change of form, so that the search pill makes room in the same frame.
  }, [full, showSearch, showInbox, readouts.length, icons.length]);

  return (
    <div
      ref={rootRef}
      data-shell-corner-root
      data-shell-corner-mode={full ? "full" : "bell"}
      data-sidekick-no-drag={desktopWindow ? "" : undefined}
      // The round widgets and the chevron are circles, so they opt out of the
      // global squircle as the mock's .round does (dev-skills/ui-surfaces);
      // .shell-float rounds the surfaced ones, and this the bare chevron.
      className="pointer-events-auto flex items-center gap-2 overflow-visible"
    >
      {/* Search leads the row on full-corner desktop routes (B75); other pages omit it (Ctrl K still works). */}
      {showSearch && onSearch ? <CornerSearchButton onOpen={onSearch} /> : null}
      {readouts.length > 0 ? (
        // One pill for every readout; hidden while none of them has a figure
        // to show yet, so an empty pill never floats on its own.
        <div data-shell-corner-pill className={CORNER_PILL_CLASS}>
          {readouts.map((widget) => (
            <Fragment key={widget.key}>{widget.render(ctx)}</Fragment>
          ))}
        </div>
      ) : null}
      {icons.map((widget) => (
        <Fragment key={widget.key}>{widget.render(ctx)}</Fragment>
      ))}
      {/* The page's own control, if it has one (corner-page-slot.ts): an app page's menu, before the Inbox icon. */}
      <div ref={setCornerPageSlot} data-shell-corner-page-slot className="contents" />
      {/* Shown on desktop only while neither the app rail nor Compact Sidebar shows the Inbox count. */}
      {showInbox ? <OperatorInbox /> : null}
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
            onCloseAutoFocus={(event) => {
              // Where the corner gave way as the menu closed, the chevron is gone: the focus goes to the Inbox icon
              // where it is drawn, else to search, unless something else has taken it.
              const root = rootRef.current;
              if (!root || root.querySelector("[data-shell-corner-chevron]")) return;
              event.preventDefault();
              if (document.activeElement === document.body) {
                (root.querySelector<HTMLElement>("[data-shell-bell]") ?? root.querySelector<HTMLElement>("[data-shell-corner-search]"))?.focus();
              }
            }}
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
                  {/* The mock's .tick, its unticked edge in the switch's off colour: the Hairline all but vanished on the menu. */}
                  <span
                    aria-hidden="true"
                    data-shell-corner-tick
                    className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] border-[1.5px] border-[hsl(var(--switch-off))] text-primary-foreground group-data-[state=checked]:border-primary group-data-[state=checked]:bg-primary"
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
              Pick what you want to glance at. Everything else stays one click away in Admin.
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
