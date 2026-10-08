import { useState } from "react";

import type { ComponentProps } from "./props-b";
import { ChromeIcon } from "./icons";
import { isSafeMediaUrl } from "./shared-b";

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
 * origin) and not an SVG; anything else draws the placeholder with the
 * description, so a card never breaks and never loads what it should not.
 * The variant's aspect box is reserved before the bytes arrive; the image
 * loads lazily. No source at all (a list item without a picture, its row
 * bound to a picture the others have) draws the empty box, so the rows still
 * line up, and says nothing: nothing is missing, there is no picture.
 */
export default function Image({ url, description, fit = "cover", variant = "largeFeature" }: ComponentProps<ImageProps>) {
  const [failed, setFailed] = useState(false);
  const safe = isSafeMediaUrl(url);
  const text = typeof description === "string" ? description : "";
  const v: ImageVariant = typeof variant === "string" && VARIANTS.has(variant) ? variant : "largeFeature";
  if (typeof url !== "string" || url.trim() === "") {
    return (
      <figure className="uc-figure" data-variant={v} data-empty="true" aria-hidden="true">
        <div className="uc-img-box" />
      </figure>
    );
  }
  return (
    <figure className="uc-figure" data-variant={v}>
      <div className="uc-img-box">
        {safe && !failed ? (
          <img className="uc-img" style={{ objectFit: (FIT[fit] ?? "cover") as React.CSSProperties["objectFit"] }} src={url} alt={text} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
        ) : (
          <div className="uc-img-placeholder" role="img" aria-label={text || "Image unavailable"}>
            <ChromeIcon name="image-off" />
            {text && v !== "icon" && v !== "avatar" && v !== "smallFeature" ? <span>{text}</span> : null}
          </div>
        )}
      </div>
    </figure>
  );
}

/** The variant is the figure's `data-variant`; styles/components.css sizes each one. */
const VARIANTS: ReadonlySet<string> = new Set<ImageVariant>(["icon", "avatar", "smallFeature", "mediumFeature", "largeFeature", "header"]);
