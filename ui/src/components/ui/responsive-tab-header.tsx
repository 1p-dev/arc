import {
  Children,
  cloneElement,
  forwardRef,
  isValidElement,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { MoreHorizontal } from "lucide-react";
import { Slot } from "@radix-ui/react-slot";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import { cn } from "@/lib/utils";

const ACTIONS_EXPAND_DELAY_MS = 100;
const ACTIONS_EXPAND_GUTTER_PX = 8;

interface ResponsiveTabHeaderProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  /**
   * A control before the tabs, such as a detail page's back button. Measured
   * with the actions, so the tabs and the actions make room for it.
   */
  leading?: ReactNode;
  actions?: ReactNode;
  collapsedActions?: ReactNode;
  persistentActions?: ReactNode;
  tabsClassName?: string;
  actionsClassName?: string;
  onActionsCollapsedChange?: (collapsed: boolean) => void;
  /**
   * Move tabs that do not fit into a "more" popover instead of letting the
   * strip scroll sideways. A scrolling strip hides tabs behind a gesture and
   * jumps under the pointer when a partly-visible tab is clicked; the popover
   * keeps every tab reachable and the strip still.
   *
   * Opt out for a strip whose children are not individually selectable tabs.
   */
  overflowTabs?: boolean;
  /** Label for the overflow trigger, e.g. "More sections". */
  overflowLabel?: string;
}

/** Width the overflow trigger needs before we decide what still fits. */
const OVERFLOW_TRIGGER_WIDTH_PX = 44;

function horizontalPadding(element: HTMLElement): number {
  const styles = window.getComputedStyle(element);
  return (Number.parseFloat(styles.paddingLeft) || 0) + (Number.parseFloat(styles.paddingRight) || 0);
}

/**
 * Shared flat tab strip. Inline actions collapse at their measured collision
 * point, independent of viewport breakpoints. Resize updates are batched to a
 * frame; expansion waits for a stable fit so dragging a window cannot flicker
 * between layouts at the boundary.
 */
function ResponsiveTabHeader({
  children,
  leading,
  actions,
  collapsedActions,
  persistentActions,
  className,
  tabsClassName,
  actionsClassName,
  onActionsCollapsedChange,
  overflowTabs = true,
  overflowLabel = "More tabs",
  ...props
}: ResponsiveTabHeaderProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const leadingRef = useRef<HTMLDivElement>(null);
  const tabsContentRef = useRef<HTMLDivElement>(null);
  const measureRowRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const persistentActionsRef = useRef<HTMLDivElement>(null);
  const collapsedRef = useRef(false);
  const animationFrameRef = useRef<number | null>(null);
  const expansionTimerRef = useRef<number | null>(null);
  const actionSwapTimerRef = useRef<number | null>(null);
  const collapseChangeRef = useRef(onActionsCollapsedChange);
  const [actionsCollapsed, setActionsCollapsed] = useState(false);
  const [actionSlotCollapsed, setActionSlotCollapsed] = useState(false);
  const tabItems = Children.toArray(children).filter(isValidElement) as ReactElement[];
  const canOverflow = overflowTabs && tabItems.length > 1;
  // The tab the person is on, read from the `active` its ResponsiveTab is given (-1 when no child says so, such as a
  // strip of tabs wrapped in a component of their own). It never goes into the menu: see the fold below.
  const activeIndex = tabItems.findIndex((item) => (item.props as ResponsiveTabProps).active === true);
  /**
   * How many tabs, from the start, stand in the strip. When the active tab is
   * further along than that, it stands at the strip's end as well, in place of
   * the tab that would have been last, so the tab on screen is never the one
   * hidden in the menu (operator, 2026-11-09).
   */
  const [visibleTabCount, setVisibleTabCount] = useState(tabItems.length);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const hasActions = Boolean(actions);
  const hasPersistentActions = Boolean(persistentActions);
  const hasLeading = Boolean(leading);
  collapseChangeRef.current = onActionsCollapsedChange;

  useLayoutEffect(() => {
    const root = rootRef.current;
    const tabsContent = tabsContentRef.current;
    const actionContainer = actionsRef.current;

    if (!root || !tabsContent || !hasActions || !actionContainer) {
      collapsedRef.current = false;
      setActionsCollapsed(false);
      return;
    }

    const clearExpansionTimer = () => {
      if (expansionTimerRef.current === null) return;
      window.clearTimeout(expansionTimerRef.current);
      expansionTimerRef.current = null;
    };

    const availableWidth = () => Math.max(0, root.clientWidth - horizontalPadding(root));
    const requiredWidth = () => (
      tabsContent.scrollWidth
      + (leadingRef.current?.offsetWidth ?? 0)
      + actionContainer.offsetWidth
      + (persistentActionsRef.current?.offsetWidth ?? 0)
    );

    const applyCollapsed = (next: boolean) => {
      if (collapsedRef.current === next) return;
      collapsedRef.current = next;
      setActionsCollapsed(next);
      collapseChangeRef.current?.(next);
    };

    const measure = () => {
      animationFrameRef.current = null;
      const available = availableWidth();
      if (available <= 0) return;

      const required = requiredWidth();
      if (required > available) {
        clearExpansionTimer();
        applyCollapsed(true);
        return;
      }

      if (!collapsedRef.current) {
        clearExpansionTimer();
        return;
      }

      clearExpansionTimer();
      if (required + ACTIONS_EXPAND_GUTTER_PX > available) return;

      expansionTimerRef.current = window.setTimeout(() => {
        expansionTimerRef.current = null;
        const stableAvailable = availableWidth();
        const stableRequired = requiredWidth();
        if (stableRequired + ACTIONS_EXPAND_GUTTER_PX <= stableAvailable) {
          applyCollapsed(false);
        }
      }, ACTIONS_EXPAND_DELAY_MS);
    };

    const scheduleMeasure = () => {
      if (animationFrameRef.current !== null) window.cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = window.requestAnimationFrame(measure);
    };

    measure();
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(root);
    observer.observe(tabsContent);
    observer.observe(actionContainer);
    if (persistentActionsRef.current) observer.observe(persistentActionsRef.current);

    return () => {
      observer.disconnect();
      clearExpansionTimer();
      if (animationFrameRef.current !== null) window.cancelAnimationFrame(animationFrameRef.current);
    };
  }, [hasActions, hasPersistentActions]);

  useLayoutEffect(() => {
    if (actionSwapTimerRef.current !== null) {
      window.clearTimeout(actionSwapTimerRef.current);
      actionSwapTimerRef.current = null;
    }

    if (!actionsCollapsed) {
      setActionSlotCollapsed(false);
      return;
    }

    actionSwapTimerRef.current = window.setTimeout(() => {
      actionSwapTimerRef.current = null;
      setActionSlotCollapsed(true);
    }, ACTIONS_EXPAND_DELAY_MS);

    return () => {
      if (actionSwapTimerRef.current !== null) {
        window.clearTimeout(actionSwapTimerRef.current);
        actionSwapTimerRef.current = null;
      }
    };
  }, [actionsCollapsed]);

  /**
   * How many tabs still fit. Widths come from a hidden row holding EVERY tab,
   * not from the live row: once a tab has been moved into the popover the live
   * row can no longer tell us how wide it was, and the count would latch.
   *
   * It refolds whenever anything it measures changes size, not only the strip:
   * the hidden row (a tab's title changed, a tab opened), the leading control
   * and both action containers (a control appeared or went). Paging a file
   * tab beside the chat renames the tab and remounts its controls without any
   * resize of the strip, and watching only the strip left the titles spilling
   * under the icons until the window moved (operator, 2026-10-26). One
   * observer delivers every change of a frame in one callback, after layout
   * and before paint: it reads every width first, then writes the count once,
   * inside `flushSync` so the refold paints in that same frame
   * (dev-skills/router-design, ResizeObserver state).
   */
  useLayoutEffect(() => {
    if (!canOverflow) {
      setVisibleTabCount(tabItems.length);
      return;
    }
    const root = rootRef.current;
    const measureRow = measureRowRef.current;
    if (!root || !measureRow) return;

    const measure = () => {
      const widths = Array.from(measureRow.children).map((child) => (
        (child as HTMLElement).offsetWidth
      ));
      const reserved = (leadingRef.current?.offsetWidth ?? 0)
        + (actionsRef.current?.offsetWidth ?? 0)
        + (persistentActionsRef.current?.offsetWidth ?? 0);
      const available = root.clientWidth - horizontalPadding(root) - reserved;
      if (available <= 0) {
        if (root.clientWidth === 0) {
          setVisibleTabCount((current) => (current === widths.length ? current : widths.length));
        }
        return;
      }

      const total = widths.reduce((sum, width) => sum + width, 0);
      if (total <= available) {
        setVisibleTabCount((current) => (current === widths.length ? current : widths.length));
        return;
      }

      // Something must go into the popover, so its trigger has to fit too.
      // The tabs from the start that fit beside it, less any room `reserved`.
      const leadingFit = (reservedWidth: number, skip: number) => {
        let used = OVERFLOW_TRIGGER_WIDTH_PX + reservedWidth;
        let fits = 0;
        for (const [index, width] of widths.entries()) {
          if (index === skip) continue;
          if (used + width > available) break;
          used += width;
          fits += 1;
        }
        return fits;
      };
      const fits = leadingFit(0, -1);
      // An active tab past that point keeps its own room first and the tabs
      // before it fill what is left; it may then stand alone with the trigger.
      // Without one, never hide every tab: one visible tab plus the popover
      // beats a bare trigger that gives no clue what section you are in.
      const activeWidth = activeIndex >= 0 ? widths[activeIndex] : undefined;
      const next = activeWidth !== undefined && activeIndex >= fits
        ? leadingFit(activeWidth, activeIndex)
        : Math.max(1, fits);
      setVisibleTabCount((current) => (current === next ? current : next));
    };

    measure();
    const observer = new ResizeObserver(() => flushSync(measure));
    for (const target of [root, measureRow, leadingRef.current, actionsRef.current, persistentActionsRef.current]) {
      if (target) observer.observe(target);
    }
    return () => observer.disconnect();
  }, [canOverflow, tabItems.length, activeIndex, actionsCollapsed, hasLeading, hasActions, hasPersistentActions]);

  const pinActive = canOverflow && activeIndex >= visibleTabCount;
  const visibleTabs = !canOverflow
    ? tabItems
    : pinActive
      ? [...tabItems.slice(0, visibleTabCount), tabItems[activeIndex]]
      : tabItems.slice(0, visibleTabCount);
  const overflowedTabs = canOverflow
    ? tabItems.filter((_, index) => index >= visibleTabCount && !(pinActive && index === activeIndex))
    : [];
  // Collapsed actions go in the shared menu unless the caller supplies its own
  // replacement. Before this they were simply hidden, which lost the buttons.
  const actionsInOverflow = actionSlotCollapsed && hasActions && !collapsedActions;
  const showOverflow = overflowedTabs.length > 0 || actionsInOverflow;

  return (
    <div
      ref={rootRef}
      data-actions-collapsed={actionsCollapsed ? "true" : "false"}
      className={cn("relative flex items-stretch border-b border-border bg-card pl-[var(--page-gutter)] pr-[var(--page-gutter-end)]", className)}
      {...props}
    >
      {leading ? (
        <div ref={leadingRef} data-tab-header-leading className="flex shrink-0 items-center">
          {leading}
        </div>
      ) : null}
      <div className={cn("flex min-w-0 flex-1 overflow-x-auto scrollbar-none", tabsClassName)}>
        <div ref={tabsContentRef} data-tab-header-tabs className="flex min-w-max items-stretch">
          {visibleTabs}
        </div>
        {showOverflow ? (
          // Pinned to the strip's right edge: when even the one tab that always stays is wider than the room, the
          // trigger covers its end rather than sliding under the controls beside the strip, out of reach.
          <div className="sticky right-0 flex shrink-0 items-center bg-card">
            <TabHeaderOverflow
              label={overflowLabel}
              open={overflowOpen}
              onOpenChange={setOverflowOpen}
              contentClassName="w-56"
            >
              <div data-tab-header-overflow-tabs className="flex flex-col">
                {overflowedTabs.map((tab) => cloneElement(tab as ReactElement<ResponsiveTabProps>, {
                  placement: "menu",
                  // A tab in the popover has done its job once clicked.
                  onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
                    (tab.props as ResponsiveTabProps).onClick?.(event);
                    setOverflowOpen(false);
                  },
                }))}
              </div>
              {/* Actions that no longer fit land in the same menu rather than
                  disappearing. A caller with its own collapsedActions keeps
                  them; this is the default for everyone else. */}
              {actionsInOverflow ? (
                <div
                  data-tab-header-overflow-actions
                  className={cn(
                    "flex flex-col items-stretch gap-1 [&_button]:w-full [&_button]:justify-start",
                    overflowedTabs.length > 0 && "mt-1 border-t border-border pt-2",
                  )}
                  onClick={() => setOverflowOpen(false)}
                >
                  {actions}
                </div>
              ) : null}
            </TabHeaderOverflow>
          </div>
        ) : null}
      </div>

      {/* Off-screen copy of every tab at its natural width. The visible row
          cannot be measured once tabs start moving into the popover. It sits in
          a clip the strip's size: unclipped, a row wider than a phone made the
          whole page scroll sideways (Voice Models' four tabs, 13 px at 390). */}
      {canOverflow ? (
        <div className="pointer-events-none invisible absolute inset-0 overflow-hidden">
          <div ref={measureRowRef} aria-hidden="true" className="absolute left-0 top-0 flex w-max items-stretch">
            {tabItems}
          </div>
        </div>
      ) : null}

      {actions ? (
        <div
          data-tab-header-action-slot
          aria-hidden={actionsCollapsed || undefined}
          // Hidden actions take no focus either: aria-hidden alone left them reachable by Tab, unseen and unnamed
          // (the 2026-10-13 accessibility audit). The collapsed copy is offered elsewhere.
          {...(actionsCollapsed ? { inert: "" } : {})}
          className={cn(
            "relative ml-auto flex w-max shrink-0 items-center transition-opacity duration-100 ease-out motion-reduce:transition-none",
            actionSlotCollapsed && "w-0",
            actionsCollapsed ? "opacity-0 pointer-events-none" : "opacity-100",
          )}
        >
          <div
            ref={actionsRef}
            data-tab-header-actions
            className={cn(
              "flex w-max items-center pl-3",
              actionSlotCollapsed && "absolute right-0 top-1/2 -translate-y-1/2",
              actionsClassName,
            )}
          >
            {actions}
          </div>
        </div>
      ) : null}

      {actionSlotCollapsed && collapsedActions ? (
        <div className="flex shrink-0 items-center pl-2 animate-in fade-in-0 zoom-in-95 duration-100 motion-reduce:animate-none">
          {collapsedActions}
        </div>
      ) : null}

      {persistentActions ? (
        <div
          ref={persistentActionsRef}
          data-tab-header-persistent-actions
          className="flex shrink-0 items-center pl-2"
        >
          {persistentActions}
        </div>
      ) : null}
    </div>
  );
}

interface ResponsiveTabProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  active?: boolean;
  muted?: boolean;
  asChild?: boolean;
  /** Trailing figure, e.g. how many rows the tab holds. `null` renders an em
   *  dash, which is how a tab says "not counted yet" without changing width as
   *  much as appearing from nothing would. Omit it for a tab with no count. */
  count?: number | null;
  /**
   * Where the tab is drawn. "strip" is the horizontal bar; "menu" is the
   * overflow popover, where the underline and the strip's padding make no
   * sense and the row should fill the popover's width.
   */
  placement?: "strip" | "menu";
}

const ResponsiveTab = forwardRef<HTMLButtonElement, ResponsiveTabProps>(
  (
    {
      active = false,
      muted = false,
      asChild = false,
      count,
      placement = "strip",
      className,
      children,
      type = "button",
      ...props
    },
    ref,
  ) => {
    const Comp = asChild ? Slot : "button";
    const inMenu = placement === "menu";
    const body = (
      <>
        {children}
        {count !== undefined ? (
          // Fixed slot, not a span that sizes to its contents. Counts reload a
          // beat after the tab is selected, and a slot that collapses to
          // nothing (or from "12" to "0") re-measures every tab beside it --
          // which is what made the strip jump under the pointer. tabular-nums
          // holds the digits steady; min-w holds the empty and one-digit
          // states at the same width as two.
          <span
            className={cn(
              "inline-block min-w-[2ch] text-center text-[10px] tabular-nums",
              active ? "text-primary" : "text-muted-foreground/60",
            )}
          >
            {count ?? "—"}
          </span>
        ) : null}
      </>
    );
    return (
      <Comp
        ref={ref}
        {...(!asChild ? { type } : {})}
        // The active tab announces itself. Callers that render a <Link> child
        // usually set this themselves; defaulting it here means a plain-button
        // tab strip is not silently worse for a screen reader.
        aria-current={active ? "page" : undefined}
        className={cn(
          "flex items-center gap-1.5 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap",
          inMenu
            ? "w-full justify-between rounded-md px-2 py-2 text-left hover:bg-accent"
            : "shrink-0 px-2.5 sm:px-4 py-2 sm:py-2.5 border-b-2",
          active
            ? inMenu ? "text-primary" : "border-primary text-primary"
            : muted
              ? cn("text-muted-foreground/50 hover:text-muted-foreground", !inMenu && "border-transparent")
              : cn("text-muted-foreground hover:text-foreground", !inMenu && "border-transparent"),
          className,
        )}
        {...props}
      >
        {asChild ? children : body}
      </Comp>
    );
  },
);
ResponsiveTab.displayName = "ResponsiveTab";

interface TabHeaderOverflowProps {
  children: ReactNode;
  label?: string;
  contentClassName?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

function TabHeaderOverflow({
  children,
  label = "More actions",
  contentClassName,
  open,
  onOpenChange,
}: TabHeaderOverflowProps) {
  // On a phone the one sheet, as everything that opens over a page there is (private-repo/1p/plans/mobile-shell/,
  // section 04): the strip's tabs that did not fit, as full-width rows.
  return (
    <ResponsivePopover
      open={open}
      onOpenChange={onOpenChange}
      trigger={
        <button
          type="button"
          // One size at every width. At 44px it was taller than the strip it
          // sits in, which stretched the whole tab row on phones.
          className="inline-flex h-8 w-8 shrink-0 self-center items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          aria-label={label}
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
      }
      title={label}
      popover={{ align: "end", arrow: true, className: cn("w-64 max-w-[calc(100vw-1rem)] p-2", contentClassName) }}
    >
      {(surface) => (surface === "sheet" ? <div className="overflow-y-auto px-2 pb-2">{children}</div> : children)}
    </ResponsivePopover>
  );
}

export { ResponsiveTab, ResponsiveTabHeader, TabHeaderOverflow };
export type { ResponsiveTabHeaderProps, ResponsiveTabProps, TabHeaderOverflowProps };
