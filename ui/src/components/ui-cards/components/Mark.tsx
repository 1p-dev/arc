/**
 * Mark (DECISIONS 67): a 40 px rounded square carrying a short code or
 * initials, in a tone, for a carrier, a brand, a person or a site; the demo's
 * airline mark at the left of a flight's route (`.airline`). The code is cut
 * to the canon's MARK_MAX_CHARS by the canon's own `readMarkCode`, as a
 * channel reads it, so a bound name never spills out of the square. A logo
 * (`image`) is drawn in place of the letters once it has loaded; until then,
 * and when it fails or is refused, the letters stay, so
 * the square never shows a broken picture or an empty box. The square's size
 * is fixed, so nothing beside it moves when the logo arrives: the logo and
 * the letters swap with a CSS crossfade on opacity alone, instant under
 * reduced motion, and nothing runs at rest. A mark is an identity, not a
 * picture to look at, so it never opens the lightbox (as an icon-sized
 * picture does not). It reads as its code, or as its accessibility label
 * ("Northwind Air") when the card gives one.
 */
import { useState } from "react";
import { readMarkCode } from "../host/canon";
import { isSafeMediaUrl } from "./shared-b";
import { toneOf, weightStyle, type ComponentProps, type Tone } from "./types";

export interface MarkProps {
  code: string;
  tone?: Tone;
  /** A logo's resolved URL (the host turns a handle into one, seam S10); only `https:` or this origin is drawn, never an SVG. */
  image?: string;
}

export default function Mark({ code, tone, image, accessibility, weight }: ComponentProps<MarkProps>) {
  const letters = readMarkCode(code);
  const logo = isSafeMediaUrl(image) ? image.trim() : null;
  // Which logo has loaded: a new logo (a ui_update) starts on the letters again until it has loaded too.
  const [loaded, setLoaded] = useState<string | null>(null);
  if (!letters && !logo) return null;
  const showing = logo !== null && loaded === logo;
  const name = accessibility?.label || letters || undefined;
  return (
    <span
      className="uc-mark"
      data-view="Mark"
      data-tone={toneOf(tone)}
      data-logo={showing ? "true" : undefined}
      role="img"
      aria-label={name}
      title={accessibility?.description}
      style={weightStyle(weight)}
    >
      <span className="uc-mark-code" aria-hidden="true">
        {letters}
      </span>
      {logo ? (
        <img
          className="uc-mark-logo"
          src={logo}
          alt=""
          aria-hidden="true"
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={() => setLoaded(logo)}
          onError={() => setLoaded((current) => (current === logo ? null : current))}
        />
      ) : null}
    </span>
  );
}
