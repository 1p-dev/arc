/**
 * The caller that reads an element's box where an action failed, and hands it to the pure classifier.
 */
import { describe, expect, it, vi } from "vitest";
import { friendlyError } from "./pw-tools-core.friendly-error.js";

const INTERCEPTED = new Error(
  [
    "locator.click: Timeout 8000ms exceeded.",
    "Call log:",
    '    - locator resolved to <button id="buy">Buy</button>',
    '      - <div id="pm" class="p">Save password?</div> intercepts pointer events',
  ].join("\n"),
);
const BUTTON = { x: 200, y: 300, width: 120, height: 40 };

describe("the box read where an action failed", () => {
  it("says covered for a real button in view", async () => {
    const error = await friendlyError(
      INTERCEPTED,
      "e1",
      { boundingBox: async () => BUTTON },
      {
        viewportSize: () => ({ width: 1280, height: 720 }),
      },
    );
    expect(error.message).toContain("[covered]");
  });

  it("asks the window for the viewport when the page has none emulated (a page attached over CDP)", async () => {
    const evaluate = vi.fn(async () => ({ width: 1280, height: 720 }));
    // The button lies below the window: an overlay logged over an element nobody can see is not one to dismiss.
    const error = await friendlyError(
      INTERCEPTED,
      "e1",
      { boundingBox: async () => ({ ...BUTTON, y: 4000 }) },
      { viewportSize: () => null, evaluate: evaluate as never },
    );
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(error.message).not.toContain("[covered]");
    expect(error.message).toContain("cannot be reached where it is");
  });

  it("does not read a box for a failure that is not about something in front or off screen", async () => {
    const boundingBox = vi.fn(async () => BUTTON);
    await friendlyError(
      new Error("locator.click: Timeout 8000ms exceeded.\n  - element is not visible"),
      "e1",
      { boundingBox },
      {},
    );
    expect(boundingBox).not.toHaveBeenCalled();
  });

  it("is careful, never covered, when the box cannot be read", async () => {
    const error = await friendlyError(
      INTERCEPTED,
      "e1",
      {
        boundingBox: async () => {
          throw new Error("element detached");
        },
      },
      { viewportSize: () => ({ width: 1280, height: 720 }) },
    );
    expect(error.message).not.toContain("[covered]");
  });

  it("reads page visibility and height on a click timeout so hidden or zero-height background tabs tell the agent to focus", async () => {
    const resolvedTimeout = new Error(
      [
        "locator.click: Timeout 8000ms exceeded.",
        "Call log:",
        '    - locator resolved to <button id="go">Go</button>',
        "    - waiting for element to be visible, enabled and stable",
      ].join("\n"),
    );

    const hiddenErr = await friendlyError(
      resolvedTimeout,
      "e9",
      { boundingBox: async () => BUTTON },
      {
        viewportSize: () => null,
        evaluate: (async () => ({ width: 1280, height: 720, hidden: true })) as never,
      },
    );
    expect(hiddenErr.message).toMatch(/background|hidden/i);
    expect(hiddenErr.message).toMatch(/focus/i);
    expect(hiddenErr.message).not.toMatch(/scroll|close anything in front/i);

    const zeroHeightErr = await friendlyError(
      resolvedTimeout,
      "e9",
      { boundingBox: async () => BUTTON },
      {
        viewportSize: () => null,
        evaluate: (async () => ({ width: 1280, height: 0, hidden: false })) as never,
      },
    );
    expect(zeroHeightErr.message).toMatch(/background|hidden|height/i);
    expect(zeroHeightErr.message).toMatch(/focus/i);
    expect(zeroHeightErr.message).not.toMatch(/scroll|close anything in front/i);
  });

  it("does not mask the original Playwright error when viewportSize throws", async () => {
    const error = await friendlyError(
      INTERCEPTED,
      "e1",
      { boundingBox: async () => BUTTON },
      {
        viewportSize: () => {
          throw new Error("target closed");
        },
        evaluate: (async () => ({ width: 1280, height: 720, hidden: false })) as never,
      },
    );
    expect(error.message).toContain("[covered]");
  });
});
