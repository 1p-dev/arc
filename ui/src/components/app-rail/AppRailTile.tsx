import { createContext, forwardRef, useContext, useMemo, useRef, useState, type FocusEvent, type HTMLAttributes, type PointerEvent, type ReactNode, type Ref } from "react";
import { Link } from "react-router-dom";
import { EntryPicture } from "@/components/entry-picture/EntryPicture";
import { INBOX_BADGE_FILL } from "@/components/inbox-unified/inbox-badge";
import { INBOX_ICON } from "@/components/nav/nav-tree";
import { shareCountBadge } from "@/components/sharing/share-counts";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { PEEK_OPEN_MS } from "@/hooks/useSidebarPeek";
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import { cn } from "@/lib/utils";
import { RAIL_ICON_PX, RAIL_LABEL_OFFSET_PX, RAIL_PICTURE_PX, RAIL_PICTURE_STYLE, RAIL_TILE_STYLE, RAIL_WIDTHS } from "./app-rail-measures";
import type { AppRailEntry, AppRailLook, AppRailPresentation } from "./app-rail-types";
import { lastInputWasKey, useWatchLastInput } from "./last-input";

const RailLabelContext = createContext({ hasProvider: false, suppressed: false });

/** Shared 250ms hover-label provider for the desktop rail, suppressed while any drag is active. */
export function RailLabelScope({ suppressed, children }: { suppressed: boolean; children: ReactNode }) {
  const value = useMemo(() => ({ hasProvider: true, suppressed }), [suppressed]);
  return (
    <TooltipProvider delayDuration={PEEK_OPEN_MS} disableHoverableContent>
      <RailLabelContext.Provider value={value}>{children}</RailLabelContext.Provider>
    </TooltipProvider>
  );
}

/** Standalone desktop tile outside `AppRail`: mounts its own 250ms provider and input watcher. */
function StandaloneRailLabel({ children }: { children: ReactNode }) {
  useWatchLastInput();
  return (
    <TooltipProvider delayDuration={PEEK_OPEN_MS} disableHoverableContent>
      {children}
    </TooltipProvider>
  );
}

/** Focus opens a rail label only when the person last used a key, not when a mouse-closed menu hands focus back. */
function openOnKeyFocus(event: FocusEvent<HTMLElement>) {
  if (!lastInputWasKey()) event.preventDefault();
}
/** Suppresses an entry's hover label while its own menu is open. */
export function RailLabelSuppress({ suppressed, children }: { suppressed: boolean; children: ReactNode }) {
  const parent = useContext(RailLabelContext);
  const value = useMemo(
    () => ({ hasProvider: parent.hasProvider, suppressed: parent.suppressed || suppressed }),
    [parent.hasProvider, parent.suppressed, suppressed],
  );
  return <RailLabelContext.Provider value={value}>{children}</RailLabelContext.Provider>;
}

/** The count's rim is the ribbon's tone, so the pill reads as lying over the picture. */
const COUNT_RIM = "shadow-[0_0_0_2px_hsl(var(--sidebar-background))]";

/** Entry fills: lighter tiles on the ribbon's tone, and a bordered white tile for the chosen entry (desktop and phone). */
const CHOSEN = "text-sidebar-foreground [--entry-tile:var(--rail-tile-chosen)]";
const RESTED = "text-sidebar-foreground [--entry-tile:var(--rail-tile)] hover:[--entry-tile:var(--rail-tile-hover)]";
const LIFTED = "group-data-[lifted]/entry:[--entry-tile:var(--rail-tile-hover)]";

// Inside the entry even with its rim, so it never touches the entry above.
const MARK_PLACE = "absolute -right-2 -top-1 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full [corner-shape:round]";
const DESKTOP_SQUARE_CORNER = "rounded-[12px]";
const RAIL_LABEL_CLASS =
  "h-[30px] border-[color:var(--rail-tooltip-border)] bg-[hsl(var(--rail-tooltip))] text-[hsl(var(--rail-tooltip-foreground))] shadow-floating [--popover-arrow:var(--rail-tooltip)] [--popover-arrow-edge:var(--rail-tooltip-border)]";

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

function CountPill({ pill }: { pill: Pill }) {
  return (
    <span aria-hidden="true" data-app-rail-count={pill.tone} className={cn(MARK_PLACE, "px-1 text-[10px] font-semibold tabular-nums", pill.fill, COUNT_RIM)}>
      {pill.text}
    </span>
  );
}

function NeedsYouMark() {
  return (
    <span aria-hidden="true" data-app-rail-mark className={cn(MARK_PLACE, "bg-sidebar text-[hsl(var(--tone-warning-fg))]")}>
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
  entry: Pick<AppRailEntry, "name" | "current" | "here" | "lit" | "count" | "badge" | "flash" | "flashKey" | "needsYou" | "to"> & {
    /** A face is drawn by whoever gives it, as large as the other pictures (`RAIL_PICTURE_PX`). */
    look: AppRailLook | { kind: "face"; face: ReactNode };
  };
  presentation?: AppRailPresentation;
  /** Desktop only: override the hover label text (defaults to `entry.name`, never the count). */
  tooltipLabel?: string;
}

/**
 * One entry as it looks: on the desktop a 44x44 icon target with its 36x36 picture, count and hover label; in the phone
 * drawer its picture, count and one-line name. Only the single entry marked `lit` carries `data-app-rail-chosen`
 * (falling back to `current || here` for standalone callers outside `AppRail`). It passes on its ref and every handler,
 * so a menu or a sheet can take it as its trigger.
 */
export const AppRailTile = forwardRef<HTMLElement, AppRailTileProps>(function AppRailTile(
  { entry, presentation = "desktop", tooltipLabel, className, style, title, "aria-label": label, onPointerEnter, ...props },
  ref,
) {
  const { name, look, current, here, lit, needsYou, to, flash, flashKey = 0 } = entry;
  const desktop = presentation === "desktop";
  const shouldFlash = desktop && Boolean(flash);
  const round = look.kind === "face" || (look.kind === "picture" && look.shape === "round");
  const pill = pillOf(entry);
  const nameRef = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  const labelCtx = useContext(RailLabelContext);
  const chosen = lit ?? (current || here);
  const widths = RAIL_WIDTHS[presentation];
  const iconPx = RAIL_ICON_PX[presentation];
  const menuOpen =
    props["aria-expanded"] === true ||
    props["aria-expanded"] === "true" ||
    (props as Record<string, unknown>)["data-state"] === "open";
  const blocked = menuOpen || labelCtx.suppressed;

  const shared = {
    ...props,
    "aria-label": label ?? spokenName(entry, pill),
    "aria-current": current ? ("page" as const) : here ? ("true" as const) : undefined,
    title: desktop ? undefined : (title ?? (cut ? name : undefined)),
    "data-sidebar-touch-target": "",
    "data-app-rail-chosen": chosen ? "" : undefined,
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      if (!desktop) {
        const shown = nameRef.current;
        setCut(shown !== null && shown.scrollWidth > shown.clientWidth);
      }
      onPointerEnter?.(event);
    },
    className: cn(
      "group/tile mx-auto flex shrink-0 cursor-pointer flex-col items-center justify-center rounded-[9px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring",
      !desktop && "gap-1",
      chosen ? CHOSEN : RESTED,
      LIFTED,
      widths.tile,
      className,
    ),
    style: { ...style, ...RAIL_TILE_STYLE[presentation] },
  };

  const content = (
    <>
      <span
        data-app-rail-picture
        data-app-rail-shape={round ? "round" : "square"}
        className={cn(
          "relative flex shrink-0 items-center justify-center group-data-[lifted]/entry:shadow-raised",
          round ? "rounded-full [corner-shape:round]" : desktop ? DESKTOP_SQUARE_CORNER : "rounded-xl",
        )}
        style={RAIL_PICTURE_STYLE}
      >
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
            iconPx={iconPx.page}
            iconStroke={1.75}
            flash={shouldFlash}
            flashKey={flashKey}
            className={desktop ? DESKTOP_SQUARE_CORNER : undefined}
          />
        ) : (
          <EntryPicture
            size={RAIL_PICTURE_PX}
            source={look.source}
            name={look.lettersFrom ?? name}
            seed={look.seed}
            fallbackIcon={look.fallbackIcon}
            iconTone={look.iconTone}
            iconPx={iconPx.other}
            iconStroke={1.75}
            shape={look.shape}
            className={desktop && !round ? DESKTOP_SQUARE_CORNER : undefined}
          />
        )}
        {shouldFlash ? <span key={`ripple-${flashKey}`} aria-hidden="true" data-alert-ripple className="alert-bell-ripple" /> : null}
        {needsYou ? <NeedsYouMark /> : pill ? <CountPill pill={pill} /> : null}
      </span>
      {desktop ? null : (
        <span
          ref={nameRef}
          data-app-rail-name
          // The size stands before the leading: cn() drops a leading that a size follows. truncate clips at the padding's
          // edge and a 12px line is lower than its letters, so the padding gives a "g" and an accent room; the margin takes
          // it back, and nothing moves.
          className={cn("text-[11px] -my-0.5 w-full truncate py-0.5 text-center font-medium leading-3", widths.name)}
        >
          {name}
        </span>
      )}
    </>
  );

  const tile = to ? (
    <Link {...shared} ref={ref as Ref<HTMLAnchorElement>} to={to} draggable={false}>{content}</Link>
  ) : (
    <button {...shared} ref={ref as Ref<HTMLButtonElement>} type="button">{content}</button>
  );

  if (!desktop) return tile;

  // Let Radix own open/close so TooltipProvider never loses its 250ms delay; only omit the content while blocked.
  const labelled = (
    <Tooltip>
      <TooltipTrigger asChild onFocus={openOnKeyFocus}>{tile}</TooltipTrigger>
      {blocked ? null : (
        <TooltipContent compact arrow side="right" sideOffset={RAIL_LABEL_OFFSET_PX} data-app-rail-label="" className={RAIL_LABEL_CLASS}>
          <span data-app-rail-label-text className="block max-w-[40ch] truncate">{tooltipLabel ?? name}</span>
        </TooltipContent>
      )}
    </Tooltip>
  );

  return labelCtx.hasProvider ? labelled : <StandaloneRailLabel>{labelled}</StandaloneRailLabel>;
});
