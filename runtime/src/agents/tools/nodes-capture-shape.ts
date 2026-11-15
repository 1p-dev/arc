/**
 * Captures shaped by the caller: what the `nodes` tool asks a Sidekick 1.1.1 for, the line that tells the model how
 * the image maps onto the window, and the points it sends back in a capture's pixels
 * (Sidekick's `docs/capture-shape-2026-11-15.md`).
 *
 * - **What is asked for.** By default a JPEG at quality 80 whose long edge is the model's own limit, which is what
 *   finding where to act needs and costs a seventh of the PNG's bytes. The agent can ask for anything else:
 *   `format: "png"` to show the person, a `region` to read small text at full resolution, a small `maxLongEdge`
 *   for a rough look. These go only to a computer advertising `sidekick.capture:shape`; an older Sidekick ignores
 *   them, so it is simply not sent them and its PNG is fitted here.
 * - **Slow links.** Every answer from 1.1.1 carries `bytes` and `tookMs`, so the round trip less `tookMs` against
 *   the bytes that crossed is the link's speed. On a link under 200 KB/s the defaults get smaller (1280 px, JPEG
 *   60) and the result says so; what the agent asked for explicitly is sent as asked.
 * - **The line.** Sidekick's own `note` reaches the model as it is. When there is none (an older Sidekick) or Player
 *   One had to shrink the image further for the model, the tool writes it: what the image covers, the scale
 *   across and down, and the formula.
 * - **Points in a capture.** The agent passes `capture` with the image's x and y and Sidekick maps them. When
 *   Player One shrank the image, it remembers by how much and scales the points back to Sidekick's image before
 *   sending them, so `capture` is right whichever image the model saw.
 */

import type { ImageSize } from "../image-sanitization.js";
import { INPUT_CLICK_COMMAND, INPUT_DRAG_COMMAND } from "./nodes-control.js";
import type { ScreenCapturePayload, ScreenCaptureRegion } from "./nodes-screen-capture.js";

export const SCREEN_CAPTURE_FORMATS = ["png", "jpeg"] as const;
export type ScreenCaptureFormat = (typeof SCREEN_CAPTURE_FORMATS)[number];

/** What the agent asked a capture to be; every field optional. */
export type CaptureShapeRequest = {
  maxLongEdge?: number;
  format?: ScreenCaptureFormat;
  quality?: number;
  region?: ScreenCaptureRegion;
};

export const CAPTURE_DEFAULT_JPEG_QUALITY = 80;
/** Below this the link is slow: a 300 KB capture takes over a second and a half to cross it. */
export const SLOW_LINK_BYTES_PER_SEC = 200 * 1024;
export const SLOW_LINK_MAX_LONG_EDGE = 1280;
export const SLOW_LINK_JPEG_QUALITY = 60;
/** Sidekick's own ceiling, whatever is asked: 2576 px on the long edge. */
export const SIDEKICK_CAPTURE_MAX_LONG_EDGE = 2576;

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readRegion(value: unknown): ScreenCaptureRegion | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const obj = typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  const [x, y, width, height] = ["x", "y", "width", "height"].map((key) => finite(obj?.[key]));
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    throw new Error(
      "region takes {x, y, width, height}: a rectangle of the window's (or display's, or page's) own pixels, from its top-left",
    );
  }
  if (width <= 0 || height <= 0) {
    throw new Error("region needs a width and a height above zero");
  }
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

/** The capture params the agent filled in, checked before anything is sent. */
export function readCaptureShape(params: Record<string, unknown>): CaptureShapeRequest {
  const maxLongEdge = finite(params.maxLongEdge);
  if (params.maxLongEdge !== undefined && (maxLongEdge === undefined || maxLongEdge < 1)) {
    throw new Error("maxLongEdge is the longest side the image may have, in pixels: 1 or more");
  }
  const rawFormat = typeof params.format === "string" ? params.format.trim().toLowerCase() : undefined;
  const format = rawFormat === "jpg" ? "jpeg" : SCREEN_CAPTURE_FORMATS.find((candidate) => candidate === rawFormat);
  if (params.format !== undefined && !format) {
    throw new Error('format is "png" or "jpeg"');
  }
  const quality = finite(params.quality);
  if (params.quality !== undefined && (quality === undefined || quality < 1 || quality > 100)) {
    throw new Error("quality is 1 to 100, for a JPEG");
  }
  if (quality !== undefined && format === "png") {
    throw new Error("quality is for a JPEG; a PNG is lossless, so leave quality out");
  }
  const region = readRegion(params.region);
  return {
    ...(maxLongEdge === undefined ? {} : { maxLongEdge: Math.round(maxLongEdge) }),
    ...(format ? { format } : {}),
    ...(quality === undefined ? {} : { quality: Math.round(quality) }),
    ...(region ? { region } : {}),
  };
}

/** Whether the agent asked for any shape at all. */
export function asksForShape(request: CaptureShapeRequest): boolean {
  return Object.keys(request).length > 0;
}

/**
 * The params a Sidekick advertising `sidekick.capture:shape` is sent: what the agent asked, and for the rest the
 * defaults, smaller on a slow link. `slowNote` is the sentence for the result when the link changed a default.
 */
export function captureShapeParams(
  request: CaptureShapeRequest,
  opts: { modelMaxLongEdge: number; linkBytesPerSec?: number },
): { params: Record<string, unknown>; slowNote?: string } {
  const slow = opts.linkBytesPerSec !== undefined && opts.linkBytesPerSec < SLOW_LINK_BYTES_PER_SEC;
  const format = request.format ?? "jpeg";
  const modelEdge = Math.min(SIDEKICK_CAPTURE_MAX_LONG_EDGE, Math.max(1, Math.floor(opts.modelMaxLongEdge)));
  const maxLongEdge = request.maxLongEdge ?? (slow ? Math.min(modelEdge, SLOW_LINK_MAX_LONG_EDGE) : modelEdge);
  const quality =
    format === "jpeg" ? (request.quality ?? (slow ? SLOW_LINK_JPEG_QUALITY : CAPTURE_DEFAULT_JPEG_QUALITY)) : undefined;
  const changed = slow && (request.maxLongEdge === undefined || (format === "jpeg" && request.quality === undefined));
  return {
    params: {
      maxLongEdge,
      format,
      ...(quality === undefined ? {} : { quality }),
      ...(request.region ? { region: request.region } : {}),
    },
    ...(changed
      ? {
          slowNote: `The link to this computer is slow (about ${Math.round((opts.linkBytesPerSec ?? 0) / 1024)} KB/s), so this capture was asked for smaller (${maxLongEdge} px${quality === undefined ? "" : `, JPEG ${quality}`}); pass maxLongEdge or quality to choose, and prefer ui_verify or a region over whole captures.`,
        }
      : {}),
  };
}

// ---- The link's speed, per computer ----

type LinkRate = { bytesPerSec: number; at: number };

const LINK_RATE_TTL_MS = 10 * 60_000;
const LINK_RATE_MAX_NODES = 64;
/**
 * Too few bytes or too short a transfer says more about latency than about the link, so only a large transfer is
 * measured. The desktop's `tookMs` includes any wait for its 500 ms pacing slot, and the round trip less `tookMs`
 * takes that wait out with the rest of the computer's own time, so a paced capture does not read as a slow link.
 */
const LINK_RATE_MIN_BYTES = 96 * 1024;
const LINK_RATE_MIN_TRANSFER_MS = 100;

const linkRates = new Map<string, LinkRate>();

/**
 * One capture's transfer, measured: the bytes that crossed (the base64 the answer carried) over the round trip
 * less the time the computer spent capturing and shaping. A reading is averaged with the last one when that is
 * recent, so one slow moment does not decide the next capture alone.
 */
export function recordCaptureTransfer(
  nodeId: string,
  sample: { roundTripMs: number; tookMs?: number; wireBytes: number },
  now: number = Date.now(),
): void {
  const transferMs = sample.roundTripMs - (sample.tookMs ?? 0);
  if (sample.wireBytes < LINK_RATE_MIN_BYTES || transferMs < LINK_RATE_MIN_TRANSFER_MS) {
    return;
  }
  const measured = sample.wireBytes / (transferMs / 1000);
  const last = linkRates.get(nodeId);
  const bytesPerSec = last && now - last.at < LINK_RATE_TTL_MS ? (last.bytesPerSec + measured) / 2 : measured;
  linkRates.delete(nodeId);
  linkRates.set(nodeId, { bytesPerSec, at: now });
  if (linkRates.size > LINK_RATE_MAX_NODES) {
    const oldest = linkRates.keys().next().value;
    if (oldest !== undefined) {
      linkRates.delete(oldest);
    }
  }
}

/** The link's recent speed to this computer, in bytes a second, or undefined when nothing recent was measured. */
export function captureLinkRate(nodeId: string, now: number = Date.now()): number | undefined {
  const last = linkRates.get(nodeId);
  return last && now - last.at < LINK_RATE_TTL_MS ? last.bytesPerSec : undefined;
}

// ---- The line ----

function round3(value: number): string {
  return String(Number(value.toFixed(3)));
}

function targetNoun(payload: ScreenCapturePayload): "window" | "display" | "screen" {
  const kind = payload.target?.kind?.toLowerCase();
  return kind === "window" || kind === "display" ? kind : "screen";
}

/**
 * What the image maps onto: the region it covers in the target's pixels, the target's size, and the target pixels
 * per pixel of Sidekick's image. From 1.1.1's fields when present, else from the old `downscaledFrom`.
 */
function captureGeometry(payload: ScreenCapturePayload): {
  region: ScreenCaptureRegion;
  target: ImageSize;
  scale: { x: number; y: number };
} {
  const whole = payload.downscaledFrom ?? { width: payload.width, height: payload.height };
  const region = payload.region ?? { x: 0, y: 0, ...whole };
  const target = payload.targetSize ?? { width: region.width, height: region.height };
  const scale = payload.pixelScale ?? { x: region.width / payload.width, y: region.height / payload.height };
  return { region, target, scale };
}

/**
 * The sentence that tells the model how the image it sees maps onto the window: Sidekick's own `note` when the
 * image reached the model as Sidekick sent it, otherwise written here for the image actually shown, with the
 * scale composed through Player One's shrink.
 */
export function captureScaleNote(payload: ScreenCapturePayload, shown: ImageSize): string {
  const shrank = shown.width !== payload.width || shown.height !== payload.height;
  if (payload.note && !shrank) {
    return payload.note;
  }
  const noun = targetNoun(payload);
  const { region, target, scale } = captureGeometry(payload);
  const across = scale.x * (payload.width / shown.width);
  const down = scale.y * (payload.height / shown.height);
  const whole = region.x === 0 && region.y === 0 && region.width === target.width && region.height === target.height;
  const unscaled = Math.abs(across - 1) < 0.0005 && Math.abs(down - 1) < 0.0005;
  if (whole && unscaled && !shrank) {
    return `Image pixels are ${noun} pixels: use them as they are.`;
  }
  const id = noun === "screen" ? "" : payload.target?.id ? ` ${payload.target.id}` : "";
  const covers = whole
    ? `the whole ${noun}, ${target.width} x ${target.height} px`
    : `${noun} pixels ${region.x},${region.y} to ${region.x + region.width},${region.y + region.height} of ${target.width} x ${target.height}`;
  const shrunk = shrank
    ? ` Player One shrank Sidekick's ${payload.width} x ${payload.height} image to fit this model.`
    : "";
  const formula = `${noun} x = ${region.x} + image x × ${round3(across)} and ${noun} y = ${region.y} + image y × ${round3(down)}`;
  // Points in a capture are for window captures only: a display's line gives the formula and no capture to act by.
  const act =
    payload.captureId && noun === "window"
      ? ` To act on a point in this image pass capture: "${payload.captureId}" with the image's x and y${shrank ? " (Player One scales them back to Sidekick's image)" : ""}; otherwise ${formula}.`
      : ` So ${formula}.`;
  return `Image ${shown.width} x ${shown.height} of ${noun}${id} (${covers}); 1 image px = ${round3(across)} ${noun} px across and ${round3(down)} down.${shrunk}${act}`;
}

// ---- Points in a shrunk capture ----

const CAPTURE_SHRINKS_MAX = 64;
/** Sidekick image pixels per pixel of the image the model saw, by computer and capture id. */
const captureShrinks = new Map<string, { x: number; y: number }>();

const shrinkKey = (nodeId: string, captureId: string) => `${nodeId}\u0000${captureId}`;

/** Remembers that the model saw this capture smaller than Sidekick sent it, so its points can be scaled back. */
export function rememberCaptureShrink(nodeId: string, payload: ScreenCapturePayload, shown: ImageSize): void {
  if (!payload.captureId || targetNoun(payload) !== "window") {
    return;
  }
  const key = shrinkKey(nodeId, payload.captureId);
  // A capture shown as sent clears what an earlier one under the same id left: a restarted Sidekick counts again.
  captureShrinks.delete(key);
  if (shown.width === payload.width && shown.height === payload.height) {
    return;
  }
  captureShrinks.set(key, { x: payload.width / shown.width, y: payload.height / shown.height });
  if (captureShrinks.size > CAPTURE_SHRINKS_MAX) {
    const oldest = captureShrinks.keys().next().value;
    if (oldest !== undefined) {
      captureShrinks.delete(oldest);
    }
  }
}

function isPoint(value: unknown): value is { x: number; y: number } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return finite(obj.x) !== undefined && finite(obj.y) !== undefined;
}

/**
 * An input call's points in Sidekick's image pixels: as given, unless the model saw that capture shrunk, when each
 * point is scaled back and rounded to Sidekick's pixel. Element ends are left alone.
 */
export function capturePointsForSidekick(
  nodeId: string,
  command: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const capture = params.capture;
  if (typeof capture !== "string" || (command !== INPUT_CLICK_COMMAND && command !== INPUT_DRAG_COMMAND)) {
    return params;
  }
  const shrink = captureShrinks.get(shrinkKey(nodeId, capture));
  if (!shrink) {
    return params;
  }
  const scale = (point: { x: number; y: number }) => ({
    ...point,
    x: Math.round(point.x * shrink.x),
    y: Math.round(point.y * shrink.y),
  });
  const next: Record<string, unknown> = { ...params };
  const x = finite(params.x);
  const y = finite(params.y);
  if (x !== undefined && y !== undefined) {
    Object.assign(next, scale({ x, y }));
  }
  for (const end of ["from", "to"] as const) {
    const point = params[end];
    if (isPoint(point)) {
      next[end] = scale(point);
    }
  }
  if (Array.isArray(params.path)) {
    next.path = params.path.map((point) => (isPoint(point) ? scale(point) : point));
  }
  return next;
}

/** For tests: forget every measured link and remembered shrink. */
export function resetCaptureShapeStateForTest(): void {
  linkRates.clear();
  captureShrinks.clear();
}
