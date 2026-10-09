/**
 * The viewer's two handoffs (planning/ui-cards/lanes/viewer-fit.md). On mai a product picture drawn whole in its
 * well (`fit: "contain"`) came back from the viewer on a cover crop of itself and then flicked to the thumbnail, and
 * every picture showed twice while it moved: its thumbnail under the fading scrim and the moving picture. The moving
 * picture now starts and ends on the thumbnail's own frame, and the thumbnail's own picture is hidden from the first
 * frame the moving one draws to the frame it lands, where the two swap inside that one frame.
 *
 * jsdom lays nothing out, so the thumbnail's box is given (a 16:9 well) and so is every picture's natural size (3:2,
 * or square for the contain case). Motion's own frame loop is sampled after every frame (its postRender step, after
 * the viewer's update), and every change to the thumbnail's visibility is caught in the task that makes it, with the
 * moving picture's state beside it. Motion calls a finished move's onComplete in a microtask after the frame, still
 * before the browser paints, which is where the close's swap happens.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { cancelFrame, frame } from "framer-motion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Image from "./Image";
import { fitRect, fromThumbnail, poseAt, thumbnailFrame } from "./lightbox-geometry";
import { host } from "./test-host";

const BOX = { left: 100, top: 200, width: 320, height: 180 };
let natural = { width: 1200, height: 800 };
const saved = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const r = this.matches("img.uc-img, button.uc-img-open, .uc-img-box") ? BOX : { left: 0, top: 0, width: 0, height: 0 };
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r } as DOMRect;
  });
  for (const [key, get] of [
    ["naturalWidth", () => natural.width],
    ["naturalHeight", () => natural.height],
    ["complete", () => true],
  ] as const) {
    saved.set(key, Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, key));
    Object.defineProperty(HTMLImageElement.prototype, key, { configurable: true, get });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(HTMLImageElement.prototype, key, descriptor);
    else delete (HTMLImageElement.prototype as unknown as Record<string, unknown>)[key];
  }
  natural = { width: 1200, height: 800 };
});

type Sample = { thumb: boolean; figure: boolean; transform: string; clip: string };

function now(): Sample {
  const img = document.querySelector<HTMLImageElement>("img.uc-img");
  const figure = document.querySelector<HTMLElement>(".uc-lightbox-figure");
  return {
    thumb: Boolean(img) && getComputedStyle(img as Element).visibility !== "hidden",
    figure: Boolean(figure) && getComputedStyle(figure as Element).visibility !== "hidden",
    transform: figure?.style.transform ?? "",
    clip: figure?.style.clipPath ?? "",
  };
}

/**
 * Records from now on: every frame (Motion's postRender step, after the viewer's update) and every moment the
 * thumbnail's own picture is hidden or shown again (a MutationObserver on its style, read in the same task, before
 * the browser could paint), with the moving picture's state at that moment.
 */
function record() {
  const frames: Sample[] = [];
  const swaps: Sample[] = [];
  const sample = () => frames.push(now());
  frame.postRender(sample, true);
  let shown: boolean | null = null;
  const observer = new MutationObserver(() => {
    const at = now();
    if (shown !== null && at.thumb !== shown) swaps.push(at);
    shown = at.thumb;
  });
  observer.observe(document.body, { attributes: true, attributeFilter: ["style"], subtree: true, childList: true });
  return {
    frames,
    swaps,
    stop: () => {
      cancelFrame(sample);
      observer.disconnect();
    },
  };
}

/** The pose that puts the fitted picture on the thumbnail's own frame, as the figure's styles. */
function thumbnailPose(fit: "cover" | "contain") {
  const fitted = fitRect(natural, { width: window.innerWidth, height: window.innerHeight });
  return poseAt(fromThumbnail(thumbnailFrame({ box: BOX, natural, fit }), fitted), 0);
}

async function openAndClose(fit: "cover" | "contain") {
  const recording = record();
  render(<Image {...host()} url="https://images.example.com/bay.png" description="The bay" fit={fit} />);
  fireEvent.click(screen.getByRole("button", { name: "View picture: The bay" }));
  const dialog = await screen.findByRole("dialog");
  // Fitted and at rest: nothing left on the figure.
  await waitFor(() => expect(dialog).toHaveAttribute("data-shown", "true"), { timeout: 4000 });
  expect((dialog.querySelector(".uc-lightbox-figure") as HTMLElement).style.transform).toBe("");
  fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
  recording.stop();
  return recording;
}

function expectHandoffs({ frames, swaps }: { frames: Sample[]; swaps: Sample[] }, fit: "cover" | "contain") {
  const pose = thumbnailPose(fit);
  // Never both in a frame: the thumbnail's own picture is hidden whenever the moving one shows.
  expect(frames.filter((s) => s.thumb && s.figure)).toEqual([]);
  // The open's first frame draws the moving picture on the thumbnail's own frame, with the thumbnail gone.
  const first = frames.find((s) => s.figure);
  expect(first).toMatchObject({ thumb: false, transform: pose.transform, clip: pose.clipPath });
  // It moved: frames between the two ends drew other poses.
  expect(frames.some((s) => s.figure && s.transform !== pose.transform && s.transform !== "")).toBe(true);
  // Two swaps, each in one task: at the open the thumbnail goes as the moving picture appears on its frame; at the
  // close it comes back as the moving picture, landed on its frame, goes.
  expect(swaps).toEqual([
    { thumb: false, figure: true, transform: pose.transform, clip: pose.clipPath },
    { thumb: true, figure: false, transform: pose.transform, clip: pose.clipPath },
  ]);
}

describe("the viewer's handoffs", () => {
  it("swaps a cover thumbnail (a 3:2 picture in a 16:9 well) for the moving picture on the thumbnail's own crop, both ways", async () => {
    expectHandoffs(await openAndClose("cover"), "cover");
  });

  it("brings a contain thumbnail back as the whole picture inside its well, not a cover crop of it", async () => {
    natural = { width: 900, height: 900 };
    expectHandoffs(await openAndClose("contain"), "contain");
    // Not where a cover crop would have put it.
    expect(thumbnailPose("cover").transform).not.toBe(thumbnailPose("contain").transform);
  });

  it("runs a close during the open back from where the open had got to, and still swaps on the thumbnail's frame", async () => {
    const recording = record();
    render(<Image {...host()} url="https://images.example.com/bay.png" description="The bay" />);
    fireEvent.click(screen.getByRole("button", { name: "View picture: The bay" }));
    const dialog = await screen.findByRole("dialog");
    // Part way in, Esc.
    await waitFor(() => expect(recording.frames.filter((s) => s.figure).length).toBeGreaterThan(3), { timeout: 4000 });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    recording.stop();
    expect(dialog).not.toHaveAttribute("data-shown");
    expectHandoffs(recording, "cover");
  });
});
