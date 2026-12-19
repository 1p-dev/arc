/**
 * The browser tool's screenshot, shaped by the caller when the browser is the person's own through the Sidekick
 * extension and it advertises `sidekick.capture:shape` (Sidekick's `docs/capture-shape-2026-11-15.md`, the
 * extension half): the same `maxLongEdge`, `format`, `quality` and `region` as a desktop capture, with `region` in
 * the viewport's CSS pixels.
 *
 * - With the cap, the agent's `type` goes as `format` when it named one, and otherwise neither, so the extension's
 *   own default (JPEG 80) applies; `maxLongEdge` defaults to the model's limit, so the image reaches the model as
 *   it was taken. The answer's `note` (the image's size, what it covers and the CSS px per image px) is shown to
 *   the model.
 * - Without it (a managed browser, a node host, an older extension, or the CDP relay), the call is today's: a PNG
 *   unless `type` says JPEG. A `region` there is not cropped, and the result says so.
 */

import { readStringParam, ToolInputError } from "./common.js";
import { readCaptureShape } from "./nodes-capture-shape.js";

/**
 * What a screenshot shoots: `ref`, or `element` (a CSS selector), inside `frame` (the iframe's CSS selector) when one
 * is given. The top-level `selector` scopes a snapshot, and on a screenshot it is the element, so an agent that names
 * the element there gets that element and not the whole view.
 *
 * - A `selector` that would otherwise be dropped (beside a `ref`, or beside a different `element`) is refused.
 * - With `ref` and `element`, the ref is shot and the result says the element was ignored: models often send
 *   `element` beside a ref as a description of it.
 * - A ref already belongs to the frame of the snapshot it came from, so `frame` beside a ref is accepted and not sent.
 *   `frame` with nothing to shoot inside it is refused, as is `labels`, which only a snapshot draws.
 */
export function readScreenshotTarget(params: Record<string, unknown>): {
  ref?: string;
  element?: string;
  frame?: string;
  note?: string;
} {
  const ref = readStringParam(params, "ref");
  const selector = readStringParam(params, "selector");
  let element = readStringParam(params, "element");
  const frame = readStringParam(params, "frame");
  if (params.labels === true) {
    throw new ToolInputError("labels is a snapshot option: snapshot with labels:true for a labelled shot.");
  }
  if (selector) {
    if (ref) {
      throw new ToolInputError("screenshot takes ref or selector, not both: give one or the other.");
    }
    if (element && element !== selector) {
      throw new ToolInputError("screenshot got a selector and a different element: give the element once.");
    }
    element = selector;
  }
  if (frame && !ref && !element) {
    throw new ToolInputError("frame needs element or selector: the element to shoot inside that frame.");
  }
  if (ref) {
    return { ref, ...(element ? { element, note: "ref used; element ignored." } : {}) };
  }
  return { element, ...(frame ? { frame } : {}) };
}

/** The refusal for `frame` on the person's own browser, whose extension is not known to look inside a frame. */
export const SCREENSHOT_FRAME_ON_EXTENSION_REFUSAL =
  "frame is not supported for screenshots of your own browser through the Sidekick extension: shoot the element without frame, or use a managed browser.";

export type BrowserScreenshotRequest = {
  targetId?: string;
  fullPage: boolean;
  ref?: string;
  element?: string;
  frame?: string;
};

/** The `/screenshot` body for this browser, and a sentence when a shape was asked of a browser that cannot take it. */
export function browserScreenshotBody(
  params: Record<string, unknown>,
  request: BrowserScreenshotRequest,
  opts: { shapes: boolean; modelMaxLongEdge: number },
): { body: Record<string, unknown>; unshaped?: string } {
  const named = typeof params.type === "string" ? params.type : undefined;
  const shape = readCaptureShape({
    format: params.format ?? named,
    maxLongEdge: params.maxLongEdge,
    quality: params.quality,
    region: params.region,
  });
  if (!opts.shapes) {
    return {
      body: { ...request, type: shape.format === "jpeg" ? "jpeg" : "png" },
      ...(shape.region || shape.maxLongEdge !== undefined || shape.quality !== undefined
        ? {
            unshaped:
              "This browser takes only whole screenshots at its own size and quality (region, maxLongEdge and quality need the Sidekick extension 1.1.1 or later), so the whole view was captured.",
          }
        : {}),
    };
  }
  return {
    body: {
      ...request,
      ...(shape.format ? { format: shape.format } : {}),
      maxLongEdge: shape.maxLongEdge ?? Math.max(1, Math.floor(opts.modelMaxLongEdge)),
      ...(shape.quality === undefined ? {} : { quality: shape.quality }),
      ...(shape.region ? { region: shape.region } : {}),
    },
  };
}

/** The extension's one sentence about the image's geometry, when its answer carried one. */
export function browserScreenshotNote(result: unknown): string | undefined {
  if (!result || typeof result !== "object") {
    return undefined;
  }
  const note = (result as { note?: unknown }).note;
  return typeof note === "string" && note.trim() ? note.trim() : undefined;
}

/** A pdf prints the whole page, so a parameter naming one part of it would be dropped: it is refused instead. */
export function refusePdfTargets(params: Record<string, unknown>): void {
  const named = (["element", "selector", "ref", "frame"] as const).filter((key) => readStringParam(params, key));
  if (named.length > 0) {
    throw new ToolInputError(`pdf prints the whole page: drop ${named.join(", ")}.`);
  }
}
