/**
 * The zoom our maps share: the bounds, the step each control takes, and the arithmetic that keeps the point under the
 * pointer still while the picture grows or shrinks. One owner, so the flow canvas (which pans by a transform) and
 * `PanViewport` (which pans by scrolling) zoom the same way. Pure: no DOM, no clock.
 */

export const MIN_ZOOM = 0.2;
export const MAX_ZOOM = 2;
/** What the + and − buttons add or take. */
export const ZOOM_BUTTON_STEP = 0.15;
/** One notch of a mouse wheel (a `deltaY` of 100 pixels), in zoom units. */
export const WHEEL_NOTCH_STEP = 0.08;
/** A pinch on a trackpad arrives as `ctrl` + wheel with small deltas, so it needs a larger share of each. */
const PINCH_WHEEL_PER_PX = 0.01;
/** The most one wheel event may move the zoom. */
const WHEEL_STEP_LIMIT = 0.2;

export function clampZoom(zoom: number, min = MIN_ZOOM, max = MAX_ZOOM): number {
  return Math.max(min, Math.min(max, zoom));
}

/** Where the picture's origin sits in the box, and how big it is drawn. */
export type MapView = { panX: number; panY: number; zoom: number };

/**
 * The view after zooming to `zoom` with the box point (`px`, `py`) held still: the picture point under it before is
 * under it after.
 */
export function zoomAtPoint(view: MapView, px: number, py: number, zoom: number): MapView {
  const ratio = zoom / view.zoom;
  return { panX: px - (px - view.panX) * ratio, panY: py - (py - view.panY) * ratio, zoom };
}

/**
 * How far one wheel event moves the zoom, signed (up is in). A notch of a mouse wheel is `WHEEL_NOTCH_STEP`; the small
 * deltas of a trackpad move it by the share they carry, so it does not leap at sixty events a second.
 */
export function wheelZoomStep(deltaY: number, deltaMode = 0, pinch = false): number {
  const pixels = deltaMode === 1 ? deltaY * 33 : deltaMode === 2 ? deltaY * 400 : deltaY;
  const perPixel = pinch ? PINCH_WHEEL_PER_PX : WHEEL_NOTCH_STEP / 100;
  return Math.max(-WHEEL_STEP_LIMIT, Math.min(WHEEL_STEP_LIMIT, -pixels * perPixel));
}

/** The zoom at which a picture of `content` size fits in a `box` with `pad` to spare each side, never past 1. */
export function fitZoom(box: { width: number; height: number }, content: { width: number; height: number }, pad = 0): number {
  if (content.width <= 0 || content.height <= 0) return 1;
  const fit = Math.min((box.width - pad * 2) / content.width, (box.height - pad * 2) / content.height);
  return clampZoom(Math.min(1, fit));
}

/**
 * The least zoom a map opens at, when it opens fitted: a node's 12px name is still about 9px on screen, which reads.
 * A picture that does not fit at it opens at it, and the rest is reached by panning (Frank, 25 Nov 2026: the org chart
 * opened at 21%, where nothing could be read). The fit button still fits the whole picture, at any zoom.
 */
export const OPEN_FIT_FLOOR = 0.75;

/** `fitZoom`, but never below `floor` (and never past 1): the zoom a map opens at. */
export function floorFitZoom(
  box: { width: number; height: number },
  content: { width: number; height: number },
  pad = 0,
  floor = OPEN_FIT_FLOOR,
): number {
  return Math.max(fitZoom(box, content, pad), clampZoom(Math.min(1, floor)));
}
