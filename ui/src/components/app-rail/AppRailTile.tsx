import { forwardRef, useRef, useState, type HTMLAttributes, type PointerEvent, type ReactNode, type Ref } from "react";
import { Link } from "react-router-dom";
import { EntryPicture } from "@/components/entry-picture/EntryPicture";
import { INBOX_BADGE_FILL } from "@/components/inbox-unified/inbox-badge";
import { INBOX_ICON } from "@/components/nav/nav-tree";
import { shareCountBadge } from "@/components/sharing/share-counts";
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import { cn } from "@/lib/utils";
import { RAIL_ICON_PX, RAIL_PICTURE_PX, RAIL_PICTURE_STYLE, RAIL_TILE_STYLE, RAIL_WIDTHS } from "./app-rail-measures";
import type { AppRailEntry, AppRailLook, AppRailPresentation } from "./app-rail-types";

/** The count's rim is the tone the entry stands on, so the pill reads as lying over the picture. */
function countRim(chosen: boolean): string {
  return cn(
    chosen
      ? "shadow-[0_0_0_2px_hsl(var(--sidebar-primary))]"
      : "shadow-[0_0_0_2px_hsl(var(--sidebar-background))] group-hover/tile:shadow-[0_0_0_2px_hsl(var(--sidebar-accent))]",
    "group-data-[lifted]/entry:shadow-[0_0_0_2px_hsl(var(--card))]",
  );
}

/**
 * An icon's tile is nearly the tone of both fills, the chosen entry's in dark and the rested one's in light, so on either
 * it takes the strip's own.
 */
const CHOSEN = "bg-sidebar-primary text-sidebar-primary-foreground [--entry-tile:var(--sidebar-background)]";
const RESTED = "text-sidebar-foreground hover:bg-sidebar-accent hover:[--entry-tile:var(--sidebar-background)]";

/** An entry held in a drag, by the mark on its place (`useRailDrag`): it lies on a light tile over the others. */
const LIFTED = "group-data-[lifted]/entry:bg-card group-data-[lifted]/entry:text-foreground group-data-[lifted]/entry:shadow-raised group-data-[lifted]/entry:[--entry-tile:var(--tile-chip)]";

// Inside the entry even with its rim, so it never touches the name above.
const MARK_PLACE = "absolute -right-2 -top-1 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full [corner-shape:round]";

interface Pill {
  tone: "plain" | keyof typeof INBOX_BADGE_FILL;
  text: string;
  fill: string;
  words: string;
}

/** What the pill shows: the Inbox's badge as it is given, or an entry's count. Null where there is nothing to count. */
function pillOf({ badge, count }: Pick<AppRailEntry, "badge" | "count">): Pill | null {
  if (badge) return { ...badge, fill: INBOX_BADGE_FILL[badge.tone] };
  const text = count ? shareCountBadge(count.value) : null;
  return count && text ? { tone: "plain", text, fill: COUNT_CIRCLE_FILL, words: count.words } : null;
}

function CountPill({ pill, chosen }: { pill: Pill; chosen: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-app-rail-count={pill.tone}
      className={cn(
        MARK_PLACE,
        "px-1 text-[10px] font-semibold tabular-nums",
        pill.fill,
        countRim(chosen),
      )}
    >
      {pill.text}
    </span>
  );
}

/** The tile's own surface behind the waiting-chat icon, so it stands clear of the picture underneath. */
function markSurface(chosen: boolean): string {
  return cn(
    chosen
      ? "bg-sidebar-primary"
      : "bg-sidebar group-hover/tile:bg-sidebar-accent",
    "group-data-[lifted]/entry:bg-card",
  );
}

/**
 * The chat list's mark on a chat that waits for the person: the Inbox's own symbol in the warning tone, without the
 * filled circle so the tray stays readable, backed by the tile's surface so it reads cleanly over the picture.
 */
function NeedsYouMark({ chosen }: { chosen: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-app-rail-mark
      className={cn(MARK_PLACE, "text-[hsl(var(--tone-warning-fg))]", markSurface(chosen))}
    >
      <INBOX_ICON className="h-3.5 w-3.5 shrink-0" strokeWidth={2.2} />
    </span>
  );
}

/** The entry's name as a screen reader says it: what waits for the person, or else its count, comes after. */
function spokenName({ name, needsYou }: Pick<AppRailEntry, "name" | "needsYou">, pill: Pill | null): string {
  if (needsYou) return `${name}, needs you`;
  return pill ? `${name}, ${pill.words}` : name;
}

export interface AppRailTileProps extends Omit<HTMLAttributes<HTMLElement>, "children"> {
  entry: Pick<AppRailEntry, "name" | "current" | "here" | "lit" | "count" | "badge" | "needsYou" | "to"> & {
    /** A face is drawn by whoever gives it, as large as the other pictures (`RAIL_PICTURE_PX`). */
    look: AppRailLook | { kind: "face"; face: ReactNode };
  };
  presentation?: AppRailPresentation;
}

/**
 * One entry as it looks: its picture, its count and its name on one line, on a link when it has an address and a button
 * when it has none. Only the single entry marked `lit` carries the darker background (falling back to `current || here`
 * for standalone callers outside `AppRail`). It passes on its ref and every handler, so a menu or a sheet can take it as
 * its trigger. A `title` or an `aria-label` given to it stands before its own, for an entry whose name doesn't say what
 * it opens.
 */
export const AppRailTile = forwardRef<HTMLElement, AppRailTileProps>(function AppRailTile(
  { entry, presentation = "desktop", className, style, title, "aria-label": label, onPointerEnter, ...props },
  ref,
) {
  const { name, look, current, here, lit, needsYou, to } = entry;
  const pill = pillOf(entry);
  const nameRef = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  const chosen = lit ?? (current || here);
  const widths = RAIL_WIDTHS[presentation];

  const shared = {
    ...props,
    "aria-label": label ?? spokenName(entry, pill),
    "aria-current": current ? ("page" as const) : here ? ("true" as const) : undefined,
    title: title ?? (cut ? name : undefined),
    "data-sidebar-touch-target": "",
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      const shown = nameRef.current;
      setCut(shown !== null && shown.scrollWidth > shown.clientWidth);
      onPointerEnter?.(event);
    },
    className: cn(
      "group/tile mx-auto flex shrink-0 cursor-pointer flex-col items-center justify-center gap-1 rounded-[9px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring",
      chosen ? CHOSEN : RESTED,
      LIFTED,
      widths.tile,
      className,
    ),
    style: { ...style, ...RAIL_TILE_STYLE },
  };

  const content = (
    <>
      <span data-app-rail-picture className="relative flex shrink-0 items-center justify-center" style={RAIL_PICTURE_STYLE}>
        {look.kind === "face" ? (
          look.face
        ) : look.kind === "glyph" ? (
          <EntryPicture
            size={RAIL_PICTURE_PX}
            source={{ kind: "icon", icon: look.icon }}
            name={name}
            seed={name}
            fallbackIcon={look.icon}
            iconTone="text"
            iconPx={RAIL_ICON_PX.page}
            iconStroke={chosen ? 2.25 : 1.75}
          />
        ) : (
          <EntryPicture
            size={RAIL_PICTURE_PX}
            source={look.source}
            name={look.lettersFrom ?? name}
            seed={look.seed}
            fallbackIcon={look.fallbackIcon}
            iconTone={look.iconTone}
            iconPx={RAIL_ICON_PX.other}
            shape={look.shape}
          />
        )}
        {needsYou ? <NeedsYouMark chosen={chosen} /> : pill ? <CountPill pill={pill} chosen={chosen} /> : null}
      </span>
      <span
        ref={nameRef}
        data-app-rail-name
        // The size stands before the leading: cn() drops a leading that a size follows. truncate clips at the padding's
        // edge and a 12px line is lower than its letters, so the padding gives a "g" and an accent room; the margin takes
        // it back, and nothing moves.
        className={cn(
          presentation === "drawer" ? "text-[11px]" : "text-[10px]",
          "-my-0.5 w-full truncate py-0.5 text-center font-medium leading-3",
          widths.name,
        )}
      >
        {name}
      </span>
    </>
  );

  return to ? (
    <Link {...shared} ref={ref as Ref<HTMLAnchorElement>} to={to} draggable={false}>
      {content}
    </Link>
  ) : (
    <button {...shared} ref={ref as Ref<HTMLButtonElement>} type="button">
      {content}
    </button>
  );
});
