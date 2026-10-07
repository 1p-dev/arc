import { useState } from "react";

import { cn } from "@/lib/utils";

import type { ComponentProps } from "./props-b";
import { Icon, isSafeMediaUrl } from "./shared-b";

export type ImageProps = {
  /** The resolved URL (the host turns a `{ src | workspace | avatar }` handle into one, seam S10). Only `https:` or a same-origin path is drawn; never an SVG. */
  src: string;
  /** Required: what the picture shows. */
  alt: string;
  /** The box the picture sits in, so nothing jumps while it loads: "16:9" (default), "4:3", "1:1", "3:2", "2:3" or a number. */
  aspect?: string | number;
  fit?: "cover" | "contain";
  caption?: string;
};

const ASPECTS: Record<string, string> = { "16:9": "16 / 9", "4:3": "4 / 3", "1:1": "1 / 1", "3:2": "3 / 2", "2:3": "2 / 3", "21:9": "21 / 9" };

function aspectValue(aspect: ImageProps["aspect"]): string {
  if (typeof aspect === "number" && Number.isFinite(aspect) && aspect > 0) return String(aspect);
  if (typeof aspect === "string" && ASPECTS[aspect]) return ASPECTS[aspect];
  return ASPECTS["16:9"];
}

/**
 * A picture in a card. The source must be `https:` (or a path on this
 * origin) and not an SVG; anything else draws the placeholder with the alt
 * text, so a card never breaks and never loads what it should not. The aspect
 * box is reserved before the bytes arrive; the image loads lazily.
 */
export default function Image({ src, alt, aspect, fit = "cover", caption }: ComponentProps<ImageProps>) {
  const [failed, setFailed] = useState(false);
  const safe = isSafeMediaUrl(src);
  const text = typeof alt === "string" ? alt : "";
  const style = { "--uicb-aspect": aspectValue(aspect) } as React.CSSProperties;
  return (
    <figure className="uicb-figure">
      <div className="uicb-img-box" style={style}>
        {safe && !failed ? (
          <img className={cn("uicb-img", fit === "contain" && "uicb-img-contain")} src={src} alt={text} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
        ) : (
          <div className="uicb-img-placeholder" role="img" aria-label={text || "Image unavailable"}>
            <Icon name="image-off" />
            {text ? <span>{text}</span> : null}
          </div>
        )}
      </div>
      {caption ? <figcaption className="uicb-figcaption">{caption}</figcaption> : null}
    </figure>
  );
}
