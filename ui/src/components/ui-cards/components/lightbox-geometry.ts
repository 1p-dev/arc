/**
 * The lightbox's geometry and its pictures (Lightbox.tsx, DECISIONS 56): the
 * fitted rect, the thumbnail's own frame (where it draws its picture and the
 * window of it that shows, by its object-fit and object-position), the pose
 * that puts the fitted picture exactly on that frame and the way between the
 * two, and the pictures of the item a picture belongs to, read from the page.
 * Kept apart from the component so each can be tested.
 */

/** A picture of the set, and the img the card draws it in (`thumb`): the viewer never shows it smaller than that (DECISIONS 80). */
export type LightboxPicture = { src: string; alt: string; caption?: string; thumb?: Element };

/** The room the picture is fitted into: the screen less the bar above and the caption line below. */
const MARGIN = { top: 64, bottom: 72, side: 16 };

/**
 * The picture's rect fitted into the viewport at its own aspect ratio, in whole pixels: its own size, or the size the
 * card drew the whole picture at (`shown`) when that is larger, so a small picture drawn large never opens smaller
 * than it was shown (DECISIONS 80); never larger than the room.
 */
export function fitRect(natural: Size, viewport: Size, shown?: Size | null) {
  const roomW = Math.max(1, viewport.width - 2 * MARGIN.side);
  const roomH = Math.max(1, viewport.height - MARGIN.top - MARGIN.bottom);
  const known = natural.width > 0 && natural.height > 0;
  const ratio = known ? natural.width / natural.height : 16 / 9;
  // As the card scaled it; the larger scale where the card stretched it (`fill`).
  const k = known && shown ? Math.max(1, shown.width / natural.width, shown.height / natural.height) : 1;
  let width = Math.min(roomW, natural.width > 0 ? natural.width * k : roomW);
  let height = width / ratio;
  if (height > roomH) {
    height = roomH;
    width = height * ratio;
  }
  width = Math.round(width);
  height = Math.round(height);
  return { left: Math.round((viewport.width - width) / 2), top: Math.round(MARGIN.top + (roomH - height) / 2), width, height };
}

/**
 * The picture's rect fitted to the viewport's width at its own aspect ratio, in whole pixels: its own width (or the
 * width the card drew the whole picture at, DECISIONS 80), capped by the room's width, with its height unconstrained
 * so a very tall picture fills the screen's width and scrolls vertically instead of shrinking to a narrow column.
 */
export function fitWidthRect(natural: Size, viewport: Size, shown?: Size | null): Rect {
  const roomW = Math.max(1, viewport.width - 2 * MARGIN.side);
  const known = natural.width > 0 && natural.height > 0;
  const ratio = known ? natural.width / natural.height : 16 / 9;
  const k = known && shown ? Math.max(1, shown.width / natural.width, shown.height / natural.height) : 1;
  const width = Math.round(Math.min(roomW, natural.width > 0 ? natural.width * k : roomW));
  const height = Math.round(width / ratio);
  return { left: Math.round((viewport.width - width) / 2), top: MARGIN.top, width, height };
}

/**
 * Whether a picture should open filled to the viewer's width and scrolling vertically: at least 1.8× taller than wide
 * (excluding ordinary landscape, square, 3:4, 2:3 and 9:16 pictures) and overflowing the viewport's room height by
 * more than 25% once filled to width (so small tall pictures or ones that already fit on a phone stay fit-to-screen).
 */
export function isTallPicture(natural: Size, viewport: Size, shown?: Size | null): boolean {
  if (natural.width <= 0 || natural.height <= 0) return false;
  if (natural.height / natural.width < 1.8) return false;
  const roomH = Math.max(1, viewport.height - MARGIN.top - MARGIN.bottom);
  return fitWidthRect(natural, viewport, shown).height > roomH * 1.25;
}

export type Rect = { left: number; top: number; width: number; height: number };
export type Size = { width: number; height: number };
/** A corner's radius, across (`h`) and down (`v`): a round corner has both the same. */
export type Radius = { h: number; v: number };
/** Corner radii in the order CSS writes them: top left, top right, bottom right, bottom left. */
export type Corners = [Radius, Radius, Radius, Radius];

const NO_CORNERS: Corners = [
  { h: 0, v: 0 },
  { h: 0, v: 0 },
  { h: 0, v: 0 },
  { h: 0, v: 0 },
];
/** The viewer's own corners on the fitted picture (`--uc-radius-sm`, the figure's border radius at rest). */
const FITTED_RADIUS = 12;

/** One `object-position` value along an axis: a percentage of the room left over, or a length; anything else centres. */
function offset(value: string | undefined, room: number): number {
  const v = (value ?? "").trim();
  if (v.endsWith("%")) return (parseFloat(v) / 100) * room;
  if (v.endsWith("px")) return parseFloat(v) || 0;
  if (v === "left" || v === "top") return 0;
  if (v === "right" || v === "bottom") return room;
  return room / 2;
}

/**
 * Where the whole picture is drawn in its box under `object-fit` and `object-position` (CSS Images 3): `cover`
 * fills the box and overflows it, `contain` fits inside it, `fill` stretches to it, `none` keeps the natural size and
 * `scale-down` is the smaller of `none` and `contain`. The rect may be larger than the box; the box cuts it.
 */
export function drawnRect(box: Rect, natural: Size, fit: string, position = "50% 50%"): Rect {
  if (fit === "fill" || natural.width <= 0 || natural.height <= 0) return { ...box };
  const across = box.width / natural.width;
  const down = box.height / natural.height;
  const k = fit === "cover" ? Math.max(across, down) : fit === "contain" ? Math.min(across, down) : fit === "none" ? 1 : fit === "scale-down" ? Math.min(1, across, down) : Math.max(across, down);
  const width = natural.width * k;
  const height = natural.height * k;
  const [x, y] = position.trim().split(/\s+/);
  return { left: box.left + offset(x, box.width - width), top: box.top + offset(y, box.height - height), width, height };
}

function intersect(a: Rect, b: Rect): Rect {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  return { left, top, width: Math.max(0, Math.min(a.left + a.width, b.left + b.width) - left), height: Math.max(0, Math.min(a.top + a.height, b.top + b.height) - top) };
}

/** How a thumbnail shows its picture: the whole picture's rect as drawn, the window of it that shows, and that window's corner radii. */
export type ThumbnailFrame = { picture: Rect; window: Rect; radii: Corners };

/**
 * The frame a thumbnail draws its picture in, read from what the page draws: the img's box with its `object-fit`
 * and `object-position`, cut by the box that clips it (the card's picture well, with its rounded corners). A corner
 * of the window is rounded only where it is the clipping box's own corner: a `contain` picture inside its well has
 * square corners, a `cover` picture takes the well's.
 */
export function thumbnailFrame(input: { box: Rect; clip?: Rect; radii?: Corners; natural: Size; fit: string; position?: string }): ThumbnailFrame {
  const clip = input.clip ?? input.box;
  const radii = input.radii ?? NO_CORNERS;
  const picture = drawnRect(input.box, input.natural, input.fit, input.position);
  const window = intersect(intersect(picture, input.box), clip);
  const near = (a: number, b: number) => Math.abs(a - b) < 0.5;
  const left = near(window.left, clip.left);
  const right = near(window.left + window.width, clip.left + clip.width);
  const top = near(window.top, clip.top);
  const bottom = near(window.top + window.height, clip.top + clip.height);
  const corner = (on: boolean, r: Radius): Radius => (on ? { h: Math.min(r.h, window.width / 2), v: Math.min(r.v, window.height / 2) } : { h: 0, v: 0 });
  return { picture, window, radii: [corner(top && left, radii[0]), corner(top && right, radii[1]), corner(bottom && right, radii[2]), corner(bottom && left, radii[3])] };
}

/**
 * The picture's pose between its thumbnail (0) and its fitted rect (1): a move and a scale of the fitted picture
 * (about its centre), and the clip that cuts it to the thumbnail's window with the window's corners, in the fitted
 * picture's own pixels.
 */
export type Pose = { x: number; y: number; scaleX: number; scaleY: number; inset: { top: number; right: number; bottom: number; left: number }; radii: Corners };

/**
 * The pose that puts the fitted picture exactly where the thumbnail draws it: the whole picture onto the
 * thumbnail's drawn rect (larger than the box for `cover`, inside it for `contain`) and the clip onto the window
 * that shows, so the picture lands on the thumbnail's own cropping, whatever its `object-fit` and `object-position`.
 */
export function fromThumbnail(frame: ThumbnailFrame, fit: Rect): Pose {
  const { picture, window } = frame;
  const scaleX = picture.width / fit.width;
  const scaleY = picture.height / fit.height;
  return {
    x: picture.left + picture.width / 2 - (fit.left + fit.width / 2),
    y: picture.top + picture.height / 2 - (fit.top + fit.height / 2),
    scaleX,
    scaleY,
    inset: {
      top: (window.top - picture.top) / scaleY,
      right: (picture.left + picture.width - (window.left + window.width)) / scaleX,
      bottom: (picture.top + picture.height - (window.top + window.height)) / scaleY,
      left: (window.left - picture.left) / scaleX,
    },
    radii: frame.radii.map((r) => ({ h: r.h / scaleX, v: r.v / scaleY })) as Corners,
  };
}

/** The pose `progress` of the way from the thumbnail (0) to the fitted rect (1), as the styles the figure takes. */
export function poseAt(start: Pose, progress: number): { transform: string; clipPath: string } {
  const p = Math.min(Math.max(progress, 0), 1);
  const mix = (from: number, to: number) => from + (to - from) * p;
  const px = (n: number) => `${n}px`;
  const { inset, radii } = start;
  const across = radii.map((r) => px(mix(r.h, FITTED_RADIUS))).join(" ");
  const down = radii.map((r) => px(mix(r.v, FITTED_RADIUS))).join(" ");
  return {
    transform: `translate(${mix(start.x, 0)}px, ${mix(start.y, 0)}px) scale(${mix(start.scaleX, 1)}, ${mix(start.scaleY, 1)})`,
    clipPath: `inset(${[inset.top, inset.right, inset.bottom, inset.left].map((n) => px(mix(n, 0))).join(" ")} round ${across} / ${down})`,
  };
}

/**
 * Reads a thumbnail's frame from the page: the img in (or at) the element that opened the viewer, its box, its
 * computed `object-fit` and `object-position`, its natural size (or the viewer's, while its own is unknown), and the
 * nearest box around it that clips it, with that box's corner radii. `null` when nothing is drawn to read.
 */
export function readThumbnail(opener: Element | null, natural: Size | null): { img: HTMLImageElement | null; frame: ThumbnailFrame } | null {
  if (!opener || !opener.isConnected) return null;
  const img = opener instanceof HTMLImageElement ? opener : opener.querySelector("img");
  const target = img ?? opener;
  const r = target.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return null;
  const box: Rect = { left: r.left, top: r.top, width: r.width, height: r.height };
  const own = img && img.naturalWidth > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : natural;
  if (!img || !own) return { img, frame: thumbnailFrame({ box, natural: own ?? { width: r.width, height: r.height }, fit: "cover" }) };
  const style = getComputedStyle(img);
  let clip: Rect | undefined;
  let radii: Corners | undefined;
  for (let el = img.parentElement; el && el !== document.body; el = el.parentElement) {
    const s = getComputedStyle(el);
    if (s.overflow === "visible" && s.overflowX !== "hidden" && s.overflowX !== "clip") continue;
    const c = el.getBoundingClientRect();
    const scale = el.offsetWidth > 0 ? c.width / el.offsetWidth : 1;
    const corner = (value: string): Radius => {
      const [a = "0", b = a] = value.trim().split(/\s+/);
      const length = (v: string, of: number) => (v.endsWith("%") ? (parseFloat(v) / 100) * of : (parseFloat(v) || 0) * scale);
      return { h: length(a, c.width), v: length(b, c.height) };
    };
    clip = { left: c.left, top: c.top, width: c.width, height: c.height };
    radii = [corner(s.borderTopLeftRadius), corner(s.borderTopRightRadius), corner(s.borderBottomRightRadius), corner(s.borderBottomLeftRadius)];
    break;
  }
  return { img, frame: thumbnailFrame({ box, clip, radii, natural: own, fit: style.objectFit || "fill", position: style.objectPosition || "50% 50%" }) };
}

/** The pictures of the item `from` belongs to, in reading order, and where `from`'s own picture is among them. */
export function collectPictures(from: Element): { pictures: LightboxPicture[]; index: number } {
  const group = from.closest(".uc-card, .uc-rcard, .uc-choice, [data-ui-cards='surface']") ?? from.parentElement ?? from;
  const images = [...group.querySelectorAll<HTMLImageElement>("button.uc-img-open img.uc-img")];
  const own = from.querySelector<HTMLImageElement>("img.uc-img") ?? (from instanceof HTMLImageElement ? from : null);
  const pictures = images.map((img) => ({ src: img.currentSrc || img.src, alt: img.alt, caption: img.closest("figure")?.querySelector("figcaption")?.textContent ?? undefined, thumb: img }));
  const index = Math.max(0, own ? images.indexOf(own) : 0);
  if (pictures.length === 0 && own) return { pictures: [{ src: own.currentSrc || own.src, alt: own.alt, thumb: own }], index: 0 };
  return { pictures, index };
}
