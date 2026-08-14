import {
  forwardRef,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { MoreHorizontal } from "lucide-react";
import { Slot } from "@radix-ui/react-slot";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

const ACTIONS_EXPAND_DELAY_MS = 100;
const ACTIONS_EXPAND_GUTTER_PX = 8;

interface ResponsiveTabHeaderProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  actions?: ReactNode;
  collapsedActions?: ReactNode;
  persistentActions?: ReactNode;
  tabsClassName?: string;
  actionsClassName?: string;
  onActionsCollapsedChange?: (collapsed: boolean) => void;
}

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
  actions,
  collapsedActions,
  persistentActions,
  className,
  tabsClassName,
  actionsClassName,
  onActionsCollapsedChange,
  ...props
}: ResponsiveTabHeaderProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const tabsContentRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const persistentActionsRef = useRef<HTMLDivElement>(null);
  const collapsedRef = useRef(false);
  const animationFrameRef = useRef<number | null>(null);
  const expansionTimerRef = useRef<number | null>(null);
  const actionSwapTimerRef = useRef<number | null>(null);
  const collapseChangeRef = useRef(onActionsCollapsedChange);
  const [actionsCollapsed, setActionsCollapsed] = useState(false);
  const [actionSlotCollapsed, setActionSlotCollapsed] = useState(false);
  const hasActions = Boolean(actions);
  const hasPersistentActions = Boolean(persistentActions);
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

  return (
    <div
      ref={rootRef}
      data-actions-collapsed={actionsCollapsed ? "true" : "false"}
      className={cn("relative flex items-stretch border-b border-border bg-card px-[var(--page-gutter)]", className)}
      {...props}
    >
      <div className={cn("flex min-w-0 flex-1 overflow-x-auto scrollbar-none", tabsClassName)}>
        <div ref={tabsContentRef} data-tab-header-tabs className="flex min-w-max items-stretch">
          {children}
        </div>
      </div>

      {actions ? (
        <div
          data-tab-header-action-slot
          aria-hidden={actionsCollapsed || undefined}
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
}

const ResponsiveTab = forwardRef<HTMLButtonElement, ResponsiveTabProps>(
  ({ active = false, muted = false, asChild = false, className, type = "button", ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return (
      <Comp
        ref={ref}
        {...(!asChild ? { type } : {})}
        // The active tab announces itself. Callers that render a <Link> child
        // usually set this themselves; defaulting it here means a plain-button
        // tab strip is not silently worse for a screen reader.
        aria-current={active ? "page" : undefined}
        className={cn(
          "shrink-0 flex items-center gap-1.5 px-2.5 sm:px-4 py-2 sm:py-2.5 text-xs sm:text-sm font-medium border-b-2 transition-colors whitespace-nowrap",
          active
            ? "border-primary text-primary"
            : muted
              ? "border-transparent text-muted-foreground/50 hover:text-muted-foreground"
              : "border-transparent text-muted-foreground hover:text-foreground",
          className,
        )}
        {...props}
      />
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
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-11 w-11 shrink-0 self-center items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:h-8 sm:w-8"
          aria-label={label}
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        arrow
        className={cn("w-64 max-w-[calc(100vw-1rem)] p-2", contentClassName)}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}

export { ResponsiveTab, ResponsiveTabHeader, TabHeaderOverflow };
export type { ResponsiveTabHeaderProps, ResponsiveTabProps, TabHeaderOverflowProps };
