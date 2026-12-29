import { Search } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { useNavigate } from "react-router-dom";
import { SEGMENT_ICON_STROKE } from "./corner-segments";
import {
  SHELL_SEARCH_LAUNCHER_LABEL,
  SHELL_SEARCH_TARGET_ATTR,
  shellSearchShortcutLabel,
  type ShellSearchModel,
} from "./useShellSearch";

/**
 * The floating search pill (private-repo/1p/plans/ui-shell/, rulings 4 and 8, B6, B7, B22,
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
 * corner and the sidebar move; under 180px the pill gives way to the corner's
 * own search button (`model.pillFits`, CornerSearchButton), as on every other
 * page, so it never runs under the corner (the mock's 160px floor would).
 *
 * ClearType (ruling 4): the floating row's surface (.shell-float) is opaque
 * bg-card with the inset square backing, no blur and no opacity on text, so
 * Chrome sees opaque paint behind the text even while the pill is composited
 * over a scrolling page.
 */
/** Under this the corner's search button stands in for the pill; the track's own formula is in index.css. */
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
  return model.showPill ? <LauncherPill fits={model.pillFits} onFits={model.setPillFits} /> : null;
}

function LauncherPill({ fits, onFits }: { fits: boolean; onFits: (fits: boolean) => void }) {
  const navigate = useNavigate();
  const trackRef = useRef<HTMLDivElement>(null);

  // The corner widens by its button when the pill goes, which narrows the track further, so the pill comes back only
  // with that much more room: at the limit the two never take turns. flushSync, so the swap paints in the same frame
  // as the resize.
  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const measure = () => {
      // No box at all: the layer is display: none below lg, where the page has neither.
      const laidOut = track.getClientRects().length > 0;
      onFits(!laidOut || track.getBoundingClientRect().width >= SHELL_SEARCH_MIN_PX);
    };
    const observer = new ResizeObserver(() => flushSync(measure));
    observer.observe(track);
    return () => {
      observer.disconnect();
      onFits(true);
    };
  }, [onFits]);

  const open = () => navigate("/search");
  const target = { [SHELL_SEARCH_TARGET_ATTR]: "" };

  return (
    <div
      ref={trackRef}
      data-shell-search
      data-collapsed={fits ? undefined : ""}
      // The height is the pill's, there or not, so that the track's box tells no room from not laid out.
      className="shell-search-track pointer-events-none mx-auto flex h-8 justify-center"
    >
      {fits ? (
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
      ) : null}
    </div>
  );
}

export default ShellSearch;
