import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ChevronRight } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import type { NavNode } from "@/components/nav/nav-tree";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PEEK_CLOSE_MS, PEEK_OPEN_MS } from "@/hooks/useSidebarPeek";

/** A page in a section's quick menu: the account menu's rows (AccountMenuContent), the current page in semibold. */
const QUICK_ITEM = "h-8 gap-2.5 rounded-[9px] px-2 py-0 text-sm";
/** The section's own row at the head of its quick menu: its name, a link to its hub page. */
const QUICK_HEAD = "h-8 gap-2 rounded-[9px] px-2 py-0 text-sm font-semibold";

/** How the quick menu was opened: the pointer resting on the icon leaves focus where it was. */
type OpenedBy = "pointer" | "keyboard";

export interface AdminRailSectionProps {
  section: NavNode;
  /** The route the operator is on (`activeNavRoute`), so the section and its page are marked. */
  activeRoute: string | null;
  /** The rail icon's classes, current or not; the rail owns its look. */
  className: string;
  iconStroke: number;
}

/**
 * One section's icon on the Admin rail (operator, 2026-11-15). A click goes to
 * the section's hub page. Its quick menu, the section's name (a link to the
 * hub) over its pages, opens when the pointer rests on the icon for the
 * sidebar's peek delay and closes a moment after the pointer leaves both, or
 * from the keyboard with the down arrow or Space, so any page is still one hop
 * away. Enter follows the link, as on any link.
 *
 * A menu the pointer opened takes no focus and gives none back when it
 * closes, so resting on the rail never pulls the caret out of a field. A tap
 * is a click: a touch has no rest.
 */
export function AdminRailSection({ section, activeRoute, className, iconStroke }: AdminRailSectionProps) {
  const navigate = useNavigate();
  const hub = section.to ?? "/admin";
  const pages = section.children ?? [];
  const current = hub === activeRoute || pages.some((page) => page.to !== undefined && page.to === activeRoute);
  const [open, setOpen] = useState(false);
  const openedBy = useRef<OpenedBy>("keyboard");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => clearTimer, [clearTimer]);

  const restOn = useCallback((event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    clearTimer();
    if (open) return;
    timer.current = setTimeout(() => {
      openedBy.current = "pointer";
      setOpen(true);
    }, PEEK_OPEN_MS);
  }, [clearTimer, open]);

  const leave = useCallback((event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    clearTimer();
    // A menu the keyboard opened stays until the keyboard or a click closes it.
    if (!open || openedBy.current !== "pointer") return;
    timer.current = setTimeout(() => setOpen(false), PEEK_CLOSE_MS);
  }, [clearTimer, open]);

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLAnchorElement>) => {
    openedBy.current = "keyboard";
    // Enter follows the link. The menu's own trigger would open on Enter, so
    // the press is taken here and the link followed by hand.
    if (event.key === "Enter" && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      clearTimer();
      setOpen(false);
      navigate(hub);
    }
  }, [clearTimer, hub, navigate]);

  // Radix's menu content takes `onOpenAutoFocus` and honours it, but the
  // dropdown's props do not name it, as it always focuses its menu: a menu the
  // pointer opened keeps focus where it was. Pinned by admin-rail.test.tsx
  // ("leaves focus where it was"), so a Radix upgrade that drops it fails there.
  const leaveFocusOnPointerOpen: object = {
    onOpenAutoFocus: (event: Event) => {
      if (openedBy.current === "pointer") event.preventDefault();
    },
  };

  return (
    <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
      <DropdownMenuTrigger asChild>
        <Link
          to={hub}
          aria-label={section.label}
          aria-current={hub === activeRoute ? "page" : undefined}
          data-admin-rail-section={section.key}
          data-current={current ? "true" : undefined}
          // A press is a click on the link, never the menu's own open-on-press.
          onPointerDown={(event) => event.preventDefault()}
          onPointerEnter={restOn}
          onPointerLeave={leave}
          onClick={() => {
            clearTimer();
            setOpen(false);
          }}
          onKeyDown={onKeyDown}
          className={className}
        >
          <section.icon className="h-5 w-5 shrink-0" strokeWidth={iconStroke} aria-hidden="true" />
        </Link>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="right"
        align="start"
        sideOffset={6}
        className="min-w-[13rem]"
        data-admin-rail-menu={section.key}
        onPointerEnter={clearTimer}
        onPointerLeave={leave}
        {...leaveFocusOnPointerOpen}
        onCloseAutoFocus={(event) => {
          if (openedBy.current === "pointer") event.preventDefault();
        }}
      >
        <DropdownMenuItem asChild className={QUICK_HEAD}>
          <Link to={hub} aria-current={hub === activeRoute ? "page" : undefined} data-admin-rail-hub>
            <span className="min-w-0 flex-1 truncate">{section.label}</span>
            <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {pages.map((page) => {
          const here = page.to !== undefined && page.to === activeRoute;
          return (
            <DropdownMenuItem key={page.key} asChild className={`${QUICK_ITEM} ${here ? "font-semibold" : ""}`}>
              <Link to={page.to ?? hub} aria-current={here ? "page" : undefined}>
                <page.icon className="h-4 w-4 shrink-0" strokeWidth={here ? 2.25 : 1.75} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{page.label}</span>
              </Link>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
