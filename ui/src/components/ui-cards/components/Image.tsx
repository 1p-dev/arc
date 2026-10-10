import { createContext, useContext, useState, type ReactNode } from "react";

import type { ComponentProps } from "./props-b";
import Lightbox from "./Lightbox";
import { collectPictures, type LightboxPicture } from "./lightbox-geometry";
import { isSafeMediaUrl } from "./shared-b";

/**
 * Whether a picture opens the lightbox (DECISIONS 56): `on` everywhere by
 * default; `pointer` inside a control that owns the keyboard (a choice row: a
 * click on its picture opens it, the row keeps Tab and Enter); `off` inside a
 * control the picture must not compete with (the closed deck, a fanned card
 * not yet opened).
 */
export type PictureOpen = "on" | "pointer" | "off";
/** Read by a Card too: its own page (DECISIONS 74) opens only where this is `on`, as a picture does. */
export const PictureOpenContext = createContext<PictureOpen>("on");

export function PicturesOpen({ value, children }: { value: PictureOpen; children: ReactNode }) {
  return <PictureOpenContext.Provider value={value}>{children}</PictureOpenContext.Provider>;
}

export type ImageFit = "contain" | "cover" | "fill" | "none" | "scaleDown";
export type ImageVariant = "icon" | "avatar" | "smallFeature" | "mediumFeature" | "largeFeature" | "header";

export type ImageProps = {
  /** The resolved URL (the host turns a `{ src | workspace | avatar }` handle into one, seam S10). Only `https:` or a same-origin path is drawn; never an SVG. */
  url: string;
  /** What the picture shows: the alt text (the validator fills it from the item title when missing). */
  description?: string;
  fit?: ImageFit;
  /** The standard A2UI variants: a 24 px icon, a round 40 px avatar, and feature pictures at three widths plus a full-width header. */
  variant?: ImageVariant;
};

const FIT: Record<ImageFit, string> = { contain: "contain", cover: "cover", fill: "fill", none: "none", scaleDown: "scale-down" };

/**
 * A picture in a card. The source must be `https:` (or a path on this
 * origin) and not an SVG; a picture refused for its source, or one that fails
 * to load (a 404, a blocked host), draws nothing at all, so a card never
 * breaks, never loads what it should not, and never shows a grey box.
 * The variant's aspect box is reserved before the bytes arrive; the image
 * loads lazily. No source at all (a list item without a picture, its row
 * bound to a picture the others have) draws the empty box, so the rows still
 * line up, and says nothing: nothing is missing, there is no picture. A
 * picture opens the lightbox on a click or a tap (DECISIONS 56, Lightbox.tsx),
 * with the pictures of the item it belongs to.
 */
export default function Image({ url, description, fit, variant = "largeFeature" }: ComponentProps<ImageProps>) {
  const [failed, setFailed] = useState(false);
  const open = useContext(PictureOpenContext);
  const [viewing, setViewing] = useState<{ pictures: LightboxPicture[]; index: number; opener: HTMLElement } | null>(null);
  const safe = isSafeMediaUrl(url);
  const text = typeof description === "string" ? description : "";
  const v: ImageVariant = typeof variant === "string" && VARIANTS.has(variant) ? variant : "largeFeature";
  // The fit the card asked for, named only when it asked (styles/components.css: a tile's large feature asked to cover
  // its box is a product's square picture, DECISIONS 70); a picture left at the default covers its box all the same.
  const asked = typeof fit === "string" && Object.hasOwn(FIT, fit) ? fit : undefined;
  if (typeof url !== "string" || url.trim() === "") {
    // A missing picture keeps its box only as a small thumbnail, so a list's rows line up; a missing feature picture
    // draws nothing (a filled recipe with no pictures drew a blank box per row, 2026-10-10).
    if (v !== "smallFeature" && v !== "icon" && v !== "avatar") return null;
    return (
      <figure className="uc-figure" data-variant={v} data-fit={asked} data-empty="true" aria-hidden="true">
        <div className="uc-img-box" />
      </figure>
    );
  }
  // A picture that is refused or fails to load draws nothing: no grey box, no alt text block, no gap in a strip or a
  // grid (a tile keeps its text, a row loses its thumbnail column); the lightbox skips it (live hotels check, 2026-10-08).
  if (!safe || failed) return null;
  // A header picture is a banner: it always covers its box, so a picture asked to fit or fill is never letterboxed
  // on the muted well or stretched (ruling 59); the whole picture is a click away in the lightbox.
  const objectFit = v === "header" ? "cover" : FIT[asked ?? "cover"];
  const picture = <img className="uc-img" style={{ objectFit: objectFit as React.CSSProperties["objectFit"] }} src={url} alt={text} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
  const openable = open !== "off" && v !== "icon";
  return (
    <figure className="uc-figure" data-variant={v} data-fit={asked}>
      <div className="uc-img-box">
        {openable ? (
          <button
            type="button"
            className="uc-img-open"
            aria-label={text ? `View picture: ${text}` : "View picture"}
            tabIndex={open === "pointer" ? -1 : undefined}
            onClick={(event) => {
              // The picture is its own control: a click on it never picks the row or opens the deck around it.
              event.stopPropagation();
              event.preventDefault();
              const opener = event.currentTarget;
              setViewing({ ...collectPictures(opener), opener });
            }}
          >
            {picture}
          </button>
        ) : (
          picture
        )}
      </div>
      {viewing ? <Lightbox pictures={viewing.pictures} index={viewing.index} opener={viewing.opener} onClose={() => setViewing(null)} /> : null}
    </figure>
  );
}

/** The variant is the figure's `data-variant`; styles/components.css sizes each one. */
const VARIANTS: ReadonlySet<string> = new Set<ImageVariant>(["icon", "avatar", "smallFeature", "mediumFeature", "largeFeature", "header"]);
