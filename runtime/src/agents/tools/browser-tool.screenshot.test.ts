import { describe, expect, it } from "vitest";
import { browserScreenshotBody, browserScreenshotNote } from "./browser-tool.screenshot.js";

const REQUEST = { targetId: "t1", fullPage: false };

describe("the browser screenshot, shaped by the caller", () => {
  it("keeps today's call for a browser without the cap: a PNG unless type says JPEG", () => {
    expect(browserScreenshotBody({}, REQUEST, { shapes: false, modelMaxLongEdge: 2576 })).toEqual({
      body: { ...REQUEST, type: "png" },
    });
    expect(browserScreenshotBody({ type: "jpeg" }, REQUEST, { shapes: false, modelMaxLongEdge: 2576 }).body).toEqual({
      ...REQUEST,
      type: "jpeg",
    });
    // A region it cannot crop is said, not silently dropped.
    const region = browserScreenshotBody({ region: { x: 0, y: 0, width: 300, height: 40 } }, REQUEST, {
      shapes: false,
      modelMaxLongEdge: 2576,
    });
    expect(region.body).not.toHaveProperty("region");
    expect(region.unshaped).toContain("only whole screenshots");
  });

  it("sends the extension the shape when it advertises it, leaving the format to its JPEG 80 default", () => {
    expect(browserScreenshotBody({}, REQUEST, { shapes: true, modelMaxLongEdge: 2576 }).body).toEqual({
      ...REQUEST,
      maxLongEdge: 2576,
    });
    expect(
      browserScreenshotBody(
        { type: "png", maxLongEdge: 1200, region: { x: 10, y: 20, width: 300, height: 40 } },
        REQUEST,
        { shapes: true, modelMaxLongEdge: 2576 },
      ).body,
    ).toEqual({ ...REQUEST, format: "png", maxLongEdge: 1200, region: { x: 10, y: 20, width: 300, height: 40 } });
    expect(browserScreenshotBody({ quality: 60 }, REQUEST, { shapes: true, modelMaxLongEdge: 1568 }).body).toEqual({
      ...REQUEST,
      maxLongEdge: 1568,
      quality: 60,
    });
  });

  it("shows the model the extension's note", () => {
    expect(browserScreenshotNote({ path: "/x.jpg", note: "Image 1280 x 720 of the viewport." })).toBe(
      "Image 1280 x 720 of the viewport.",
    );
    expect(browserScreenshotNote({ path: "/x.png" })).toBeUndefined();
  });
});
