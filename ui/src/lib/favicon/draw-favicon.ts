import type { FaviconFace, FaviconInitials, FaviconLead } from "./favicon-face";
import { lucideIconSvgUrl } from "./lucide-svg";

/**
 * Draws a face as the tab icon: a round badge on a 64px canvas, returned as a
 * PNG data URL. 64 is four times a 16px tab and twice a 32px (high-density)
 * one, so the browser scales it down by whole steps and the edges stay crisp.
 *
 * The badge carries its own ground (the picture, the pastel, the primary), so
 * it reads on a light tab bar and a dark one alike.
 *
 * Never throws and never leaves anything to clean up: a picture that fails to
 * load, or that would taint the canvas (a cross-origin host that sends no
 * CORS header), falls through to the next picture, then to the initials; null
 * only when this browser cannot draw at all.
 */
export const FAVICON_PX = 64;

const CENTRE = FAVICON_PX / 2;
const GLYPH_PX = 38;
const FONT_STACK = `Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`;

type Picture = CanvasImageSource & { naturalWidth?: number; naturalHeight?: number; width: number; height: number };

export interface FaviconDrawDeps {
  createCanvas(size: number): HTMLCanvasElement;
  loadImage(url: string): Promise<Picture>;
  /** A bundled project icon as an SVG URL, or null when it will not render. */
  lucideSvgUrl(name: string, size: number): Promise<string | null>;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    // Without it a picture from another origin draws but taints the canvas;
    // with it, a host that sends no CORS header fails here instead, early.
    if (!url.startsWith("data:")) img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("favicon picture failed to load"));
    img.src = url;
  });
}

const browserDeps: FaviconDrawDeps = {
  createCanvas(size) {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    return canvas;
  },
  loadImage,
  lucideSvgUrl: lucideIconSvgUrl,
};

/** Paint on a fresh round canvas and export it; throws when the canvas is tainted. */
function paint(deps: FaviconDrawDeps, draw: (ctx: CanvasRenderingContext2D) => void): string {
  const canvas = deps.createCanvas(FAVICON_PX);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no 2d context");
  ctx.save();
  ctx.beginPath();
  ctx.arc(CENTRE, CENTRE, CENTRE, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();
  draw(ctx);
  ctx.restore();
  return canvas.toDataURL("image/png");
}

function fillDisc(ctx: CanvasRenderingContext2D, colour: string): void {
  ctx.fillStyle = colour;
  ctx.fillRect(0, 0, FAVICON_PX, FAVICON_PX);
}

/**
 * As `object-cover`: the picture's centred square, filling the disc. A square
 * picture is drawn whole: Chrome reports 150 by 150 for an SVG with only a
 * viewBox (the Player One mark, the generated faces) but crops it at another
 * size, which drew the mark small in a corner (found in Chromium, 2026-11-15).
 */
function drawCover(ctx: CanvasRenderingContext2D, img: Picture): void {
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (!width || !height || width === height) {
    ctx.drawImage(img, 0, 0, FAVICON_PX, FAVICON_PX);
    return;
  }
  const side = Math.min(width, height);
  ctx.drawImage(img, (width - side) / 2, (height - side) / 2, side, side, 0, 0, FAVICON_PX, FAVICON_PX);
}

function drawInitials(deps: FaviconDrawDeps, { text, fill, ink }: FaviconInitials): string {
  return paint(deps, (ctx) => {
    fillDisc(ctx, fill);
    // The sidebar's badge sets two letters at about 42% of its size; one
    // letter gets more room. Bold, because semibold thins out at 16px.
    const size = Math.round(FAVICON_PX * (text.length > 1 ? 0.44 : 0.56));
    ctx.font = `700 ${size}px ${FONT_STACK}`;
    ctx.fillStyle = ink;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    const metrics = ctx.measureText(text);
    const ascent = metrics.actualBoundingBoxAscent || size * 0.72;
    const descent = metrics.actualBoundingBoxDescent || 0;
    ctx.fillText(text, CENTRE, CENTRE + (ascent - descent) / 2, FAVICON_PX * 0.8);
  });
}

async function drawLead(deps: FaviconDrawDeps, lead: FaviconLead): Promise<string | null> {
  if (lead.kind === "picture") {
    for (const url of lead.urls) {
      try {
        const img = await deps.loadImage(url);
        return paint(deps, (ctx) => drawCover(ctx, img));
      } catch {
        // Not loaded, or it tainted the canvas: the next picture, or the initials.
      }
    }
    return null;
  }

  const url = lead.lucide ? await deps.lucideSvgUrl(lead.lucide, GLYPH_PX) : lead.url;
  if (!url) return null;
  const img = await deps.loadImage(url);
  // An icon is a one-colour shape, drawn light on the primary as the
  // sidebar's project row draws it: tint it on its own canvas, then centre it.
  const glyph = deps.createCanvas(GLYPH_PX);
  const glyphCtx = glyph.getContext("2d");
  if (!glyphCtx) return null;
  glyphCtx.drawImage(img, 0, 0, GLYPH_PX, GLYPH_PX);
  glyphCtx.globalCompositeOperation = "source-in";
  glyphCtx.fillStyle = lead.ink;
  glyphCtx.fillRect(0, 0, GLYPH_PX, GLYPH_PX);
  const offset = (FAVICON_PX - GLYPH_PX) / 2;
  return paint(deps, (ctx) => {
    fillDisc(ctx, lead.fill);
    ctx.drawImage(glyph, offset, offset);
  });
}

export async function drawFavicon(face: FaviconFace, deps: FaviconDrawDeps = browserDeps): Promise<string | null> {
  if (face.lead) {
    try {
      const drawn = await drawLead(deps, face.lead);
      if (drawn) return drawn;
    } catch {
      // Fall through to the initials.
    }
  }
  try {
    return drawInitials(deps, face.initials);
  } catch {
    return null;
  }
}
