/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arcLiveFile, clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * Live arc's scroll bars: the chat's, drawn by the web UI's own `/html-preview-scrollbar.js` for the page and for each
 * box the app marks. jsdom has no layout, so sizes are set by hand here; `ui/e2e/live-arc-scrollbar.spec.ts` looks at
 * the real thing in a browser.
 */

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
const SCRIPT = read("public/html-preview-scrollbar.js");
const BOX = "data-arc-overlay-scrollbar-box";
const TRACK = "data-arc-overlay-scrollbar-track";
const root = document.documentElement;
const FRAME_MS = 16;

const runScrollbar = () => new Function(SCRIPT)();
const one = (selector: string) => document.querySelector(selector) as HTMLElement;
const trackOf = (box: HTMLElement) => box.parentElement?.querySelector(`:scope > [${TRACK}]`) as HTMLElement;

/** Live arc's page with every tab built, over a connection that never answers. */
function startApp() {
  document.body.innerHTML = new DOMParser().parseFromString(arcLiveFile("index.html"), "text/html").body.innerHTML;
  (window as unknown as { PlayerOne: unknown }).PlayerOne = { connect: () => new Promise(() => {}) };
  runArcLiveScripts();
}

function size(
  el: HTMLElement,
  sizes: Partial<Record<"scrollHeight" | "clientHeight" | "scrollWidth" | "clientWidth", number>>,
) {
  for (const [name, value] of Object.entries(sizes)) Object.defineProperty(el, name, { configurable: true, value });
}

beforeEach(() => {
  vi.useFakeTimers();
  // A frame is 16 ms of the fake clock.
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(
    (run) => window.setTimeout(() => run(0), FRAME_MS) as unknown as number,
  );
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => window.clearTimeout(id));
  // jsdom has no canvas, which the script asks only for a colour it cannot read itself.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  for (const track of root.querySelectorAll(`[${TRACK}]`)) track.remove();
  for (const name of root.getAttributeNames().filter((attr) => attr.startsWith("data-arc-overlay-scrollbar")))
    root.removeAttribute(name);
  clearArcLiveGlobals();
});

describe("Live arc's scroll bars", () => {
  it("come from the web UI's script, loaded last, once the app has built its boxes", () => {
    const named = [...arcLiveFile("index.html").matchAll(/<script src="([^"]+)" defer>/g)].map((match) => match[1]);
    expect(named.slice(-2)).toEqual(["app.js", "/html-preview-scrollbar.js"]);
  });

  it("are drawn for the page, both tab rows, and Organization's search results and detail", () => {
    startApp();
    runScrollbar();
    expect(root.getAttribute("data-arc-overlay-scrollbar")).toBe("1");
    expect([...root.querySelectorAll(`:scope > [${TRACK}]`)].map((track) => track.getAttribute(TRACK))).toEqual([
      "y",
      "x",
    ]);
    const boxes = [...document.querySelectorAll<HTMLElement>(`[${BOX}]`)];
    expect(boxes.map((box) => [box.parentElement?.className, box.getAttribute(BOX)])).toEqual([
      ["tabs-frame", "x"],
      ["org-results", "y"],
      ["org-panel", "y"],
      ["tabs-frame", "x"],
    ]);
    for (const box of boxes) expect(trackOf(box).getAttribute(TRACK)).toBe(box.getAttribute(BOX));
    // A tab row holds tabs and nothing else, so what reads it aloud finds only tabs.
    for (const track of document.querySelectorAll(`[${TRACK}]`)) expect(track.closest('[role="tablist"]')).toBeNull();
  });

  it("mark every box the app's stylesheets let scroll", () => {
    startApp();
    const scrolling = ["pulse.css", "pages.css"]
      .flatMap((sheet) => [
        ...read(`../runtime/assets/apps/arc-live/${sheet}`)
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .matchAll(/([^{}]+)\{([^{}]*)\}/g),
      ])
      .filter(([, , body]) => /overflow(-[xy])?:\s*(auto|scroll)/.test(body))
      .map(([, selector]) => selector.trim());
    expect(scrolling.sort()).toEqual([".org-scroll", ".tabs"]);
    for (const selector of scrolling) {
      const found = [...document.querySelectorAll(selector)];
      expect(found.length).toBeGreaterThan(0);
      for (const box of found) expect([selector, box.hasAttribute(BOX)]).toEqual([selector, true]);
    }
  });

  it("show on the box that scrolled alone, fade after two seconds, and scroll it when dragged", () => {
    startApp();
    const box = one(".org-panel > .org-scroll");
    size(box, { scrollHeight: 1000, clientHeight: 208 });
    runScrollbar();
    const track = trackOf(box);
    expect([track.style.display, track.getAttribute("data-visible")]).toEqual(["block", "0"]);

    box.scrollTop = 396;
    box.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(FRAME_MS);
    expect(track.getAttribute("data-visible")).toBe("1");
    expect(trackOf(one(".org-results > .org-scroll")).getAttribute("data-visible")).toBe("0");
    expect(root.querySelector(`:scope > [${TRACK}="y"]`)?.getAttribute("data-visible")).toBe("0");
    vi.advanceTimersByTime(2_000);
    expect(track.getAttribute("data-visible")).toBe("0");

    track.dispatchEvent(new MouseEvent("pointerdown", { clientY: 100 }));
    track.dispatchEvent(new MouseEvent("pointermove", { clientY: 120 }));
    expect(box.scrollTop).toBeGreaterThan(396);
    track.dispatchEvent(new MouseEvent("pointerup", { clientY: 120 }));
    expect(track.getAttribute("data-dragging")).toBe("0");
  });

  it("leave the browser's bar until the script runs, which leaves alone a page that styles its own", () => {
    const css = ["tokens.css", "pulse.css", "pages.css"]
      .map((sheet) => read(`../runtime/assets/apps/arc-live/${sheet}`))
      .join("\n")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    const styled = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(
        ([, selector, body]) => /scrollbar-(width|color)\s*:/.test(body) || selector.includes("::-webkit-scrollbar"),
      )
      .flatMap(([, selector]) => selector.split(",").map((part) => part.trim()))
      .filter((selector) => /^(html|body|:root|\*)/.test(selector));
    expect(styled.length).toBeGreaterThan(0);
    for (const selector of styled) expect(selector).toMatch(/^html\[data-arc-overlay-scrollbar="1"\]/);
  });
});

describe("the script on a page that marks no box", () => {
  it("draws the page's own two bars and nothing else", () => {
    document.body.innerHTML = '<div style="overflow: auto"><p>Notes</p></div>';
    runScrollbar();
    expect(document.querySelectorAll(`[${TRACK}]`)).toHaveLength(2);
    expect(document.body.querySelectorAll(`[${TRACK}]`)).toHaveLength(0);
  });
});

describe("the script on a page with many marked boxes", () => {
  const COUNT = 50;
  let measured = 0;

  /** Fifty marked boxes, each in a frame of its own, that count how often their height is measured. */
  function manyBoxes(): HTMLElement[] {
    document.body.innerHTML = `<div><div ${BOX}="y"></div></div>`.repeat(COUNT);
    const boxes = [...document.querySelectorAll<HTMLElement>(`[${BOX}]`)];
    for (const box of boxes) {
      size(box, { clientHeight: 100 });
      Object.defineProperty(box, "scrollHeight", {
        configurable: true,
        get: () => {
          measured += 1;
          return 1000;
        },
      });
    }
    return boxes;
  }

  it("measures each box that scrolled once a frame, and no other", () => {
    const boxes = manyBoxes();
    runScrollbar();
    const scrollBy = (some: HTMLElement[], by: number) => {
      for (const box of some) {
        box.scrollTop += by;
        box.dispatchEvent(new Event("scroll"));
      }
    };
    measured = 0;
    scrollBy(boxes, 10);
    scrollBy(boxes, 10);
    vi.advanceTimersByTime(FRAME_MS);
    expect(measured).toBe(COUNT);
    expect(boxes.every((box) => trackOf(box).getAttribute("data-visible") === "1")).toBe(true);

    measured = 0;
    scrollBy(boxes.slice(0, 1), 10);
    vi.advanceTimersByTime(FRAME_MS);
    expect(measured).toBe(1);
  });

  it("still shows a box's bar when its content changes in the frame it scrolls", async () => {
    const [box] = manyBoxes();
    runScrollbar();
    box.append("more");
    await Promise.resolve();
    box.scrollTop = 10;
    box.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(FRAME_MS);
    expect(trackOf(box).getAttribute("data-visible")).toBe("1");
  });

  it("leaves the browser's bars when its first pass fails", () => {
    const [box] = manyBoxes();
    Object.defineProperty(box, "scrollHeight", {
      configurable: true,
      get: () => {
        throw new Error("not available");
      },
    });
    runScrollbar();
    expect(root.hasAttribute("data-arc-overlay-scrollbar")).toBe(false);
    expect(document.querySelectorAll(`[${TRACK}]`)).toHaveLength(0);
  });

  it("gives the browser's bars back first when it stops", () => {
    const [box] = manyBoxes();
    runScrollbar();
    expect(root.getAttribute("data-arc-overlay-scrollbar")).toBe("1");
    const fail = () => {
      throw new Error("not available");
    };
    Object.defineProperty(box, "removeEventListener", { configurable: true, value: fail });
    Object.defineProperty(box, "scrollHeight", { configurable: true, get: fail });
    box.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(FRAME_MS);
    expect(root.hasAttribute("data-arc-overlay-scrollbar")).toBe(false);
    expect(document.querySelectorAll(`[${TRACK}]`)).toHaveLength(0);
  });
});
