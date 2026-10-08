/**
 * The lightbox's geometry and its pictures (Lightbox.tsx, DECISIONS 56): the
 * fitted rect, the pose that puts the fitted picture back on its thumbnail and
 * the way between the two, and the pictures of the item a picture belongs to,
 * read from the page. Kept apart from the component so each can be tested.
 */

export type LightboxPicture = { src: string; alt: string; caption?: string };

/** The room the picture is fitted into: the screen less the bar above and the caption line below. */
const MARGIN = { top: 64, bottom: 72, side: 16 };

/** The picture's rect fitted into the viewport at its own aspect ratio, in whole pixels. */
export function fitRect(natural: { width: number; height: number }, viewport: { width: number; height: number }) {
  const roomW = Math.max(1, viewport.width - 2 * MARGIN.side);
  const roomH = Math.max(1, viewport.height - MARGIN.top - MARGIN.bottom);
  const ratio = natural.width > 0 && natural.height > 0 ? natural.width / natural.height : 16 / 9;
  let width = Math.min(roomW, natural.width > 0 ? natural.width : roomW);
  let height = width / ratio;
  if (height > roomH) {
    height = roomH;
    width = height * ratio;
  }
  width = Math.round(width);
  height = Math.round(height);
  return { left: Math.round((viewport.width - width) / 2), top: Math.round(MARGIN.top + (roomH - height) / 2), width, height };
}

/** The picture's pose between its thumbnail (0) and its fitted rect (1): a move, a scale and a crop. */
export type Pose = { x: number; y: number; scale: number; cropX: number; cropY: number; radius: number };

/**
 * The pose that puts the fitted picture back on its thumbnail: a transform
 * back to the thumbnail's box and the clip that crops it to the thumbnail's
 * shape (a thumbnail shows the middle of the picture, `object-fit: cover`).
 */
export function fromThumbnail(thumb: { left: number; top: number; width: number; height: number }, fit: { left: number; top: number; width: number; height: number }): Pose {
  const scale = Math.max(thumb.width / fit.width, thumb.height / fit.height);
  return {
    x: thumb.left + thumb.width / 2 - (fit.left + fit.width / 2),
    y: thumb.top + thumb.height / 2 - (fit.top + fit.height / 2),
    scale,
    // The part of the scaled picture outside the thumbnail's box, in the fitted picture's own pixels.
    cropX: (fit.width * scale - thumb.width) / 2 / scale,
    cropY: (fit.height * scale - thumb.height) / 2 / scale,
    radius: 10 / scale,
  };
}

/** The pose `progress` of the way from the thumbnail to the fitted rect, as the styles the figure takes. */
export function poseAt(start: Pose, progress: number): { transform: string; clipPath: string } {
  const p = Math.min(Math.max(progress, 0), 1);
  const mix = (from: number, to: number) => from + (to - from) * p;
  return {
    transform: `translate(${mix(start.x, 0)}px, ${mix(start.y, 0)}px) scale(${mix(start.scale, 1)})`,
    clipPath: `inset(${mix(start.cropY, 0)}px ${mix(start.cropX, 0)}px round ${mix(start.radius, 12)}px)`,
  };
}

/** The pictures of the item `from` belongs to, in reading order, and where `from`'s own picture is among them. */
export function collectPictures(from: Element): { pictures: LightboxPicture[]; index: number } {
  const group = from.closest(".uc-card, .uc-rcard, .uc-choice, [data-ui-cards='surface']") ?? from.parentElement ?? from;
  const images = [...group.querySelectorAll<HTMLImageElement>("button.uc-img-open img.uc-img")];
  const own = from.querySelector<HTMLImageElement>("img.uc-img") ?? (from instanceof HTMLImageElement ? from : null);
  const pictures = images.map((img) => ({ src: img.currentSrc || img.src, alt: img.alt, caption: img.closest("figure")?.querySelector("figcaption")?.textContent ?? undefined }));
  const index = Math.max(0, own ? images.indexOf(own) : 0);
  if (pictures.length === 0 && own) return { pictures: [{ src: own.currentSrc || own.src, alt: own.alt }], index: 0 };
  return { pictures, index };
}
