import { beforeEach, describe, expect, it } from "vitest";
import {
  captureLinkRate,
  capturePointsForSidekick,
  captureScaleNote,
  recordCaptureTransfer,
  rememberCaptureShrink,
  resetCaptureShapeStateForTest,
} from "./nodes-capture-shape.js";
import type { ScreenCapturePayload } from "./nodes-screen-capture.js";

const WINDOW_CAPTURE: ScreenCapturePayload = {
  format: "jpeg",
  base64: "",
  width: 1669,
  height: 893,
  target: { kind: "window", id: "921452" },
  captureId: "cap-17",
  region: { x: 0, y: 0, width: 1669, height: 893 },
  targetSize: { width: 1669, height: 893 },
  pixelScale: { x: 1, y: 1 },
  note: "Image pixels are window pixels: use them as they are.",
};

describe("the capture's line", () => {
  it("is Sidekick's own when the model sees the image as Sidekick sent it", () => {
    expect(captureScaleNote(WINDOW_CAPTURE, { width: 1669, height: 893 })).toBe(WINDOW_CAPTURE.note);
  });

  it("is written for the image shown when Player One shrank it, offering capture for a window", () => {
    const line = captureScaleNote(WINDOW_CAPTURE, { width: 1200, height: 642 });
    expect(line).toBe(
      "Image 1200 x 642 of window 921452 (the whole window, 1669 x 893 px); 1 image px = 1.391 window px across and 1.391 down. Player One shrank Sidekick's 1669 x 893 image to fit this model. To act on a point in this image pass capture: \"cap-17\" with the image's x and y (Player One scales them back to Sidekick's image); otherwise window x = 0 + image x × 1.391 and window y = 0 + image y × 1.391.",
    );
  });

  it("offers no capture for a display, whose pixels input cannot take", () => {
    const display = { ...WINDOW_CAPTURE, target: { kind: "display", id: "DISPLAY1" }, captureId: "cap-3" };
    const line = captureScaleNote(display, { width: 1280, height: 685 });
    expect(line).not.toContain("capture:");
    expect(line).toContain("So display x = 0 + image x ×");
  });
});

describe("the link's speed", () => {
  beforeEach(() => resetCaptureShapeStateForTest());

  it("takes the computer's own time out, a wait for the pacing slot included, so a paced capture is not slow", () => {
    // 400 KB that took 700 ms door to door, 600 of them on the computer (100 shaping, 500 waiting to be paced).
    recordCaptureTransfer("pc-1", { roundTripMs: 700, tookMs: 600, wireBytes: 400 * 1024 }, 0);
    expect(captureLinkRate("pc-1", 0)).toBeGreaterThan(1024 * 1024);
  });

  it("measures only a large transfer, and forgets a reading after ten minutes", () => {
    recordCaptureTransfer("pc-1", { roundTripMs: 3000, tookMs: 100, wireBytes: 20 * 1024 }, 0);
    expect(captureLinkRate("pc-1", 0)).toBeUndefined();
    recordCaptureTransfer("pc-1", { roundTripMs: 4100, tookMs: 100, wireBytes: 400 * 1024 }, 0);
    expect(captureLinkRate("pc-1", 0)).toBe(100 * 1024);
    expect(captureLinkRate("pc-1", 10 * 60_000)).toBeUndefined();
  });
});

describe("points in a shrunk capture", () => {
  beforeEach(() => resetCaptureShapeStateForTest());

  it("are scaled back to Sidekick's image for a capture the model saw smaller, and left alone otherwise", () => {
    rememberCaptureShrink("pc-1", WINDOW_CAPTURE, { width: 1200, height: 642 });
    expect(capturePointsForSidekick("pc-1", "input.click", { x: 601, y: 320, capture: "cap-17" })).toEqual({
      x: 836,
      y: 445,
      capture: "cap-17",
    });
    expect(
      capturePointsForSidekick("pc-1", "input.drag", {
        from: { element: "e1" },
        to: { x: 100, y: 100 },
        path: undefined,
        capture: "cap-17",
      }),
    ).toMatchObject({ from: { element: "e1" }, to: { x: 139, y: 139 } });
    // Another capture, another computer, or no capture: as given.
    expect(capturePointsForSidekick("pc-1", "input.click", { x: 6, y: 7, capture: "cap-18" })).toEqual({
      x: 6,
      y: 7,
      capture: "cap-18",
    });
    expect(capturePointsForSidekick("pc-2", "input.click", { x: 6, y: 7, capture: "cap-17" })).toMatchObject({ x: 6 });
    expect(capturePointsForSidekick("pc-1", "input.click", { x: 6, y: 7 })).toEqual({ x: 6, y: 7 });
    // A capture under the same id shown as sent, as from a restarted Sidekick counting again, clears the shrink.
    rememberCaptureShrink("pc-1", WINDOW_CAPTURE, { width: 1669, height: 893 });
    expect(capturePointsForSidekick("pc-1", "input.click", { x: 601, y: 320, capture: "cap-17" })).toEqual({
      x: 601,
      y: 320,
      capture: "cap-17",
    });
  });
});
