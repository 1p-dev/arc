import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  installPwToolsCoreTestHooks,
  setPwToolsCoreCurrentPage,
  setPwToolsCoreCurrentRefLocator,
} from "./pw-tools-core.test-harness.js";

installPwToolsCoreTestHooks();
let mod: typeof import("./pw-tools-core.js");

describe("pw-tools-core", () => {
  beforeEach(async () => {
    vi.resetModules();
    mod = await import("./pw-tools-core.js");
  });

  it("clamps timeoutMs for scrollIntoView", async () => {
    const scrollIntoViewIfNeeded = vi.fn(async () => {});
    setPwToolsCoreCurrentRefLocator({ scrollIntoViewIfNeeded });
    setPwToolsCoreCurrentPage({});

    await mod.scrollIntoViewViaPlaywright({
      cdpUrl: "http://127.0.0.1:18792",
      targetId: "T1",
      ref: "1",
      timeoutMs: 50,
    });

    expect(scrollIntoViewIfNeeded).toHaveBeenCalledWith({ timeout: 500 });
  });
  it.each([
    {
      name: "strict mode violations for scrollIntoView",
      errorMessage: 'Error: strict mode violation: locator("aria-ref=1") resolved to 2 elements',
      expectedMessage: /Run a new snapshot/i,
    },
    {
      name: "not-visible timeouts for scrollIntoView",
      errorMessage: 'Timeout 5000ms exceeded. waiting for locator("aria-ref=1") to be visible',
      expectedMessage: /not found or not visible/i,
    },
  ])("rewrites $name", async ({ errorMessage, expectedMessage }) => {
    const scrollIntoViewIfNeeded = vi.fn(async () => {
      throw new Error(errorMessage);
    });
    setPwToolsCoreCurrentRefLocator({ scrollIntoViewIfNeeded });
    setPwToolsCoreCurrentPage({});

    await expect(
      mod.scrollIntoViewViaPlaywright({
        cdpUrl: "http://127.0.0.1:18792",
        targetId: "T1",
        ref: "1",
      }),
    ).rejects.toThrow(expectedMessage);
  });
  it.each([
    {
      name: "strict mode violations into snapshot hints",
      errorMessage: 'Error: strict mode violation: locator("aria-ref=1") resolved to 2 elements',
      expectedMessage: /Run a new snapshot/i,
    },
    {
      name: "not-visible timeouts into snapshot hints",
      errorMessage: 'Timeout 5000ms exceeded. waiting for locator("aria-ref=1") to be visible',
      expectedMessage: /not found or not visible/i,
    },
  ])("rewrites $name", async ({ errorMessage, expectedMessage }) => {
    const click = vi.fn(async () => {
      throw new Error(errorMessage);
    });
    setPwToolsCoreCurrentRefLocator({ click });
    setPwToolsCoreCurrentPage({});

    await expect(
      mod.clickViaPlaywright({
        cdpUrl: "http://127.0.0.1:18792",
        targetId: "T1",
        ref: "1",
      }),
    ).rejects.toThrow(expectedMessage);
  });
  // Playwright's own words for a screen-reader-only link, captured from a real
  // click on one (2026-09-21). "locator resolved to" is what says the element
  // was found, so the answer must not say "not found" or send the agent for a
  // new snapshot that will hand it the same ref.
  it("says an element that was found but cannot be reached is hidden, not missing or stale", async () => {
    const click = vi.fn(async () => {
      throw new Error(
        [
          "locator.click: Timeout 8000ms exceeded.",
          "Call log:",
          "  - waiting for locator('aria-ref=e5')",
          '    - locator resolved to <a href="/i/keyboard_shortcuts">View keyboard shortcuts</a>',
          "  - attempting click action",
          "    2 × waiting for element to be visible, enabled and stable",
          "      - element is not visible",
        ].join("\n"),
      );
    });
    setPwToolsCoreCurrentRefLocator({ click });
    setPwToolsCoreCurrentPage({});

    const failure = mod.clickViaPlaywright({ cdpUrl: "http://127.0.0.1:18792", targetId: "T1", ref: "e5" });
    await expect(failure).rejects.toThrow(/on the page but hidden/);
    await expect(failure).rejects.toThrow(/choose a different element/);
    await expect(failure).rejects.not.toThrow(/not found|Run a new snapshot/i);
  });

  it("says a covered element is covered, with the mark a caller reads it by", async () => {
    const click = vi.fn(async () => {
      throw new Error("Element is not receiving pointer events because another element intercepts pointer events");
    });
    // The box is read on the error path, where the page is to hand: an ordinary button in view.
    const boundingBox = vi.fn(async () => ({ x: 200, y: 300, width: 120, height: 40 }));
    setPwToolsCoreCurrentRefLocator({ click, boundingBox });
    setPwToolsCoreCurrentPage({ viewportSize: () => ({ width: 1280, height: 720 }) });

    await expect(
      mod.clickViaPlaywright({
        cdpUrl: "http://127.0.0.1:18792",
        targetId: "T1",
        ref: "1",
      }),
    ).rejects.toThrow(/\[covered\].*covered by another element/);
  });

  it("says a skip link clipped to a pixel is hidden, reading its box where the click failed", async () => {
    const click = vi.fn(async () => {
      throw new Error(
        [
          "locator.click: Timeout 8000ms exceeded.",
          "Call log:",
          "  - waiting for locator('aria-ref=e2')",
          '    - locator resolved to <a href="#main">Skip to main content</a>',
          "  - attempting click action",
          '      - <a id="home" href="/">Home</a> intercepts pointer events',
        ].join("\n"),
      );
    });
    const boundingBox = vi.fn(async () => ({ x: 0, y: 0, width: 1, height: 1 }));
    setPwToolsCoreCurrentRefLocator({ click, boundingBox });
    setPwToolsCoreCurrentPage({ viewportSize: () => ({ width: 1280, height: 720 }) });

    const failure = mod.clickViaPlaywright({ cdpUrl: "http://127.0.0.1:18792", targetId: "T1", ref: "e2" });
    await expect(failure).rejects.toThrow(/on the page but hidden/);
    await expect(failure).rejects.not.toThrow(/\[covered\]|Dismiss|Home/);
  });

  it("is careful, never saying covered, when the element's box cannot be read", async () => {
    const click = vi.fn(async () => {
      throw new Error("<div id=\"x\">y</div> intercepts pointer events");
    });
    const boundingBox = vi.fn(async () => {
      throw new Error("element detached");
    });
    setPwToolsCoreCurrentRefLocator({ click, boundingBox });
    setPwToolsCoreCurrentPage({});

    const failure = mod.clickViaPlaywright({ cdpUrl: "http://127.0.0.1:18792", targetId: "T1", ref: "e5" });
    await expect(failure).rejects.not.toThrow(/\[covered\]/);
  });
});
