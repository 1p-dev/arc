import { Search } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { SEGMENT_ICON_STROKE } from "./corner-segments";
import {
  SHELL_SEARCH_LAUNCHER_LABEL,
  SHELL_SEARCH_TARGET_ATTR,
  shellSearchShortcutLabel,
  type ShellSearchModel,
} from "./useShellSearch";

/**
 * The floating search pill (planning/ui-shell, rulings 4 and 8, B6, B7, B22,
 * B32): on the new-chat page only, as the launcher. The mock's .search-pill,
 * class for class: an h-8 button on the raised tier (the floating tier on
 * hover), 12px in on the left and 8px on the right with a 9px gap, the search
 * glyph and "Search everything…" in the muted tone, and the Ctrl K hint as a
 * hairline keycap on the page tone. It opens /search, the whole search, as
 * its words say; Ctrl K focuses it (useShellSearch).
 *
 * Desktop only (hidden below lg by its layer in Layout). /search has its own
 * input in the page (SearchQueryInput) and the live-filter pages theirs in the
 * page header row (PageFilterInput), so neither needs the pill.
 *
 * Width: min(440px, the page column minus the corner on both sides minus
 * 48px), never under 180px. The track (.shell-search-track in index.css) is
 * that formula with no floor, so a ResizeObserver on it sees the column, the
 * corner and the sidebar move; under 180px the pill gives way to a 32px round
 * button at the same spot, so it never runs under the corner (the mock's
 * 160px floor would).
 *
 * ClearType (ruling 4): the floating row's surface (.shell-float) is opaque
 * bg-card with the inset square backing, no blur and no opacity on text, so
 * Chrome sees opaque paint behind the text even while the pill is composited
 * over a scrolling page.
 */
/** Under this the pill collapses to the round button; the track's own formula is in index.css. */
export const SHELL_SEARCH_MIN_PX = 180;

/**
 * The mock's .search-pill on the floating row's one surface (.shell-float in
 * index.css, B34), shared by the launcher and the page inputs (ShellSearchField).
 */
export const SHELL_PILL_CLASS =
  "shell-float flex min-w-0 items-center gap-[9px] pl-3 pr-2 text-muted-foreground hover:shadow-floating";

/** The mock's kbd: 11px medium, muted, a 1px hairline keycap with 5px corners on the page tone. */
export const SHELL_KBD_CLASS =
  "shrink-0 rounded-[5px] border border-input bg-background px-[5px] py-[3px] font-sans text-[11px] font-medium leading-none text-muted-foreground";

export interface ShellSearchProps {
  model: ShellSearchModel;
}

export function ShellSearch({ model }: ShellSearchProps) {
  return model.showPill ? <LauncherPill /> : null;
}

function LauncherPill() {
  const navigate = useNavigate();
  const trackRef = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState(false);

  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const measure = () => {
      const width = track.getBoundingClientRect().width;
      // 0 is "not laid out" (the layer is display: none below lg, jsdom has
      // no layout), not "no room": keep the last verdict.
      if (width === 0) return;
      setCollapsed(width < SHELL_SEARCH_MIN_PX);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(track);
    return () => observer.disconnect();
  }, []);

  const open = () => navigate("/search");
  const target = { [SHELL_SEARCH_TARGET_ATTR]: "" };

  return (
    <div
      ref={trackRef}
      data-shell-search
      data-collapsed={collapsed ? "" : undefined}
      className="shell-search-track pointer-events-none mx-auto flex justify-center"
    >
      {collapsed ? (
        <button
          type="button"
          onClick={open}
          {...target}
          title="Search chats, agents, sessions and files"
          aria-label="Search"
          aria-keyshortcuts="Control+K Meta+K"
          // A circle, so it opts out of the global squircle (the mock's .round).
          className="shell-float pointer-events-auto flex w-8 shrink-0 items-center justify-center text-muted-foreground [corner-shape:round] hover:shadow-floating"
        >
          <Search className="h-4 w-4" strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
        </button>
      ) : (
        <button
          type="button"
          onClick={open}
          {...target}
          title="Search chats, agents, sessions and files"
          aria-keyshortcuts="Control+K Meta+K"
          className={`${SHELL_PILL_CLASS} pointer-events-auto w-full text-left`}
        >
          <Search className="h-4 w-4 shrink-0" strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-xs">{SHELL_SEARCH_LAUNCHER_LABEL}</span>
          <kbd aria-hidden="true" className={SHELL_KBD_CLASS}>
            {shellSearchShortcutLabel()}
          </kbd>
        </button>
      )}
    </div>
  );
}

export default ShellSearch;
