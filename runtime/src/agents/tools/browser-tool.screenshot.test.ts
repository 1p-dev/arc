import { describe, expect, it } from "vitest";
import {
  browserScreenshotBody,
  browserScreenshotNote,
  readScreenshotTarget,
  refusePdfTargets,
} from "./browser-tool.screenshot.js";

describe("what a screenshot shoots", () => {
  it("takes a selector as the element when no element or ref is given", () => {
    expect(readScreenshotTarget({ selector: ' [data-testid="org-popup"] ' })).toEqual({
      element: '[data-testid="org-popup"]',
    });
    expect(readScreenshotTarget({ selector: "#a", element: "#a" })).toEqual({ element: "#a" });
  });

  it("keeps ref and element as they were without a selector, and notes an element beside a ref", () => {
    expect(readScreenshotTarget({})).toEqual({ ref: undefined, element: undefined });
    expect(readScreenshotTarget({ ref: "e1" })).toEqual({ ref: "e1" });
    expect(readScreenshotTarget({ ref: "e1", element: "#b" })).toEqual({
      ref: "e1",
      element: "#b",
      note: "ref used; element ignored.",
    });
  });

  it("looks for the element inside the frame it names; a ref keeps its own frame", () => {
    expect(readScreenshotTarget({ selector: "#total", frame: "iframe#pay" })).toEqual({
      element: "#total",
      frame: "iframe#pay",
    });
    expect(readScreenshotTarget({ element: "#total", frame: "iframe#pay" })).toEqual({
      element: "#total",
      frame: "iframe#pay",
    });
    expect(readScreenshotTarget({ ref: "e1", frame: "iframe#pay" })).toEqual({ ref: "e1" });
  });

  it("refuses frame with nothing to shoot in it, and labels, which only a snapshot draws", () => {
    expect(() => readScreenshotTarget({ frame: "iframe#pay" })).toThrow(
      "frame needs element or selector: the element to shoot inside that frame.",
    );
    expect(() => readScreenshotTarget({ element: "#a", labels: true })).toThrow(
      "labels is a snapshot option: snapshot with labels:true for a labelled shot.",
    );
    expect(readScreenshotTarget({ element: "#a", labels: false })).toEqual({ element: "#a" });
  });

  it("refuses a selector it would otherwise drop", () => {
    expect(() => readScreenshotTarget({ selector: "#a", ref: "e1" })).toThrow(
      "screenshot takes ref or selector, not both: give one or the other.",
    );
    expect(() => readScreenshotTarget({ selector: "#a", element: "#b" })).toThrow(
      "screenshot got a selector and a different element: give the element once.",
    );
  });
});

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

describe("a pdf of the page", () => {
  it("refuses a parameter that names one part of the page", () => {
    expect(() => refusePdfTargets({ element: "#a", ref: "e1" })).toThrow(
      "pdf prints the whole page: drop element, ref.",
    );
    expect(() => refusePdfTargets({ selector: "#a", frame: "iframe" })).toThrow(
      "pdf prints the whole page: drop selector, frame.",
    );
    expect(() => refusePdfTargets({ targetId: "t1", fullPage: true, element: " " })).not.toThrow();
  });
});
