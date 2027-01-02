import { useState } from "react";
import type { LucideIcon } from "lucide-react";
import { getProjectIconOption } from "@/components/projects/project-icons";
import { resolveInitialsDisplay } from "@/lib/initials-avatar";
import { getProjectIconAssetUrl } from "@/lib/project-avatar";
import { cn } from "@/lib/utils";
import { entryLetters, type EntryPictureSource } from "./entry-picture";

/** Named by their pixels: a menu's rows are 20, the app rail's entries 36, the chat list's rows 40. */
const SIZES = {
  20: { box: "h-5 w-5", corner: "rounded-md", glyph: "h-3 w-3", letters: "text-[9px]" },
  36: { box: "h-9 w-9", corner: "rounded-xl", glyph: "h-[18px] w-[18px]", letters: "text-sm" },
  40: { box: "h-10 w-10", corner: "rounded-xl", glyph: "h-[18px] w-[18px]", letters: "text-sm" },
} as const;
export type EntryPictureSize = keyof typeof SIZES;

const ROUND = "rounded-full [corner-shape:round]";
const BOX = "inline-flex shrink-0 items-center justify-center overflow-hidden";
/** Whoever lays a picture on a fill of nearly this tone sets `--entry-tile`, or the tile vanishes in it. */
const TILE = "bg-[hsl(var(--entry-tile,var(--tile-chip)))]";
/** `text` for a drawn icon, `mask` for one that is an image's shape. */
const ICON_TONES = {
  text: { text: "text-current", mask: "bg-current" },
  brand: { text: "text-brand-icon", mask: "bg-brand-icon" },
  alert: { text: "text-destructive", mask: "bg-destructive" },
  muted: { text: "text-muted-foreground", mask: "bg-muted-foreground" },
} as const;
export type EntryPictureIconTone = keyof typeof ICON_TONES;

export interface EntryPictureProps {
  source: EntryPictureSource;
  /** What the letters are taken from. */
  name: string;
  /** What the letters' tint is picked by: an id that outlives a rename. */
  seed: string;
  /** Drawn when the name has no letters to take: the icon of the entry's kind. */
  fallbackIcon: LucideIcon;
  size?: EntryPictureSize;
  shape?: "square" | "round";
  /** `alert` is the red of the All entry's globe, `muted` the plus, `text` the tone of the name beside it. */
  iconTone?: EntryPictureIconTone;
  /** The icon's own size inside its tile; by the picture's size when not given. */
  iconPx?: number;
  iconStroke?: number;
  flash?: boolean;
  flashKey?: number;
  className?: string;
}

/**
 * The picture of a thing in a list: an image, an icon on a quiet tile, or letters on a steady tint. An image that does
 * not load, and a stored icon name that means nothing, give way to the letters, and a name with no letters to the
 * kind's icon, so there is always a picture and it is always the same size.
 *
 * Decorative: the entry's name stands beside it, so it is hidden from screen readers.
 */
export function EntryPicture({
  source,
  name,
  seed,
  fallbackIcon,
  size = 36,
  shape = "square",
  iconTone = "brand",
  iconPx,
  iconStroke = 2,
  flash = false,
  flashKey = 0,
  className,
}: EntryPictureProps) {
  // The address that failed, not a flag: a new address is tried without waiting for a reset.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const measures = SIZES[size];
  const box = cn(BOX, measures.box, shape === "round" ? ROUND : measures.corner, className);
  const glyph = cn("shrink-0", measures.glyph);
  const glyphSize = iconPx === undefined ? undefined : { width: iconPx, height: iconPx };

  if (source.kind === "image" && source.src && source.src !== failedSrc) {
    return (
      <img
        src={source.src}
        alt=""
        aria-hidden="true"
        data-entry-picture="image"
        loading="lazy"
        decoding="async"
        draggable={false}
        className={cn(box, source.fit === "contain" ? "object-contain" : "object-cover")}
        onError={() => setFailedSrc(source.src)}
      />
    );
  }

  const iconTile = (Icon: LucideIcon) => {
    const icon = <Icon className={cn(glyph, ICON_TONES[iconTone].text)} style={glyphSize} strokeWidth={iconStroke} />;
    return (
      <span aria-hidden="true" data-entry-picture="icon" className={cn(box, TILE)}>
        {flash ? <span key={flashKey} className="inline-flex alert-bell-icon-flash">{icon}</span> : icon}
      </span>
    );
  };

  if (source.kind === "icon") return iconTile(source.icon);
  if (source.kind === "icon-ref") {
    if (source.value.startsWith("lucide:")) return iconTile(getProjectIconOption(source.value.slice("lucide:".length)).icon);
    const url = getProjectIconAssetUrl(source.value);
    if (url) {
      return (
        <span aria-hidden="true" data-entry-picture="icon" className={cn(box, TILE)}>
          <span
            className={cn(glyph, ICON_TONES[iconTone].mask)}
            style={{ ...glyphSize, WebkitMask: `url("${url}") center / contain no-repeat`, mask: `url("${url}") center / contain no-repeat` }}
          />
        </span>
      );
    }
  }

  const fallbackLetters = entryLetters(name);
  const display = resolveInitialsDisplay({
    value: source.kind === "letters" ? source.value : undefined,
    seed,
    fallbackText: fallbackLetters ?? "",
  });
  if (!display.text) return iconTile(fallbackIcon);
  return (
    <span
      aria-hidden="true"
      data-entry-picture="letters"
      translate="no"
      className={cn(box, measures.letters, "font-semibold leading-none", display.className)}
      style={display.style}
    >
      {display.text}
    </span>
  );
}
