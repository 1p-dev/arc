/**
 * What `toAIFriendlyError` tells the agent when an element was found and still could not be acted on. The
 * three reasons (covered, off screen, hidden) have three remedies, and Playwright's call log is the only
 * thing that tells them apart. The logs here are what Playwright prints, kept as it prints them.
 */
import { describe, expect, it } from "vitest";
import {
  COVERED_MARK,
  classifyBlocked,
  type FriendlyErrorHints,
  isCoveredRefusal,
  isScreenReaderOnlyBox,
  toAIFriendlyError,
} from "./pw-tools-core.shared.js";

/** A real overlay's target: a button of ordinary size, in view. */
const IN_VIEW: FriendlyErrorHints = {
  box: { x: 200, y: 300, width: 120, height: 40 },
  viewport: { width: 1280, height: 720 },
};

const log = (...lines: string[]): Error =>
  new Error(["locator.click: Timeout 8000ms exceeded.", "Call log:", ...lines].join("\n"));

const resolved = [
  "  - waiting for locator('aria-ref=e48')",
  '    - locator resolved to <button id="add-to-cart-sauce-labs-bike-light" class="btn btn_primary btn_small btn_inventory" data-test="add-to-cart-sauce-labs-bike-light">Add to cart</button>',
  "  - attempting click action",
];

const COVERED_LOG = log(
  ...resolved,
  "    2 × waiting for element to be visible, enabled and stable",
  "      - element is visible, enabled and stable",
  "      - scrolling into view if needed",
  "      - done scrolling",
  '      - <div id="pm-save" class="pm-prompt pm-prompt--save extra-class">Save password? <button>Not now</button></div> intercepts pointer events',
  "    - retrying click action",
  "      - waiting 20ms",
);

const OFF_SCREEN_LOG = log(
  ...resolved,
  "    - waiting for element to be visible, enabled and stable",
  "    - element is visible, enabled and stable",
  "    - scrolling into view if needed",
  "    - done scrolling",
  "    - element is outside of the viewport",
  "  - retrying click action",
);

const HIDDEN_LOG = log(
  ...resolved,
  "    2 × waiting for element to be visible, enabled and stable",
  "      - element is not visible",
);

describe("a click that was found and could not be acted on", () => {
  it("says COVERED when something intercepts pointer events, names it, and says how to go on", () => {
    const text = toAIFriendlyError(COVERED_LOG, "e48", IN_VIEW).message;
    expect(isCoveredRefusal(text)).toBe(true);
    expect(text).toContain(COVERED_MARK);
    expect(text).toContain('<div id="pm-save" class="pm-prompt pm-prompt--save extra-class">Save password?');
    expect(text).toMatch(/Dismiss it/);
    expect(text).toContain("POST /cover");
    expect(text).not.toMatch(/screen reader|Skip to main content|choose a different element/);
  });

  it("names an interceptor inside another tree, by its own tag, id and class only", () => {
    const text = toAIFriendlyError(
      log(
        ...resolved,
        '  - <iframe id="consent" class="cmp" src="https://cmp.example/?token=SECRET" data-x="y"></iframe> from <div class="cmp-host"> subtree intercepts pointer events',
      ),
      "e48",
      IN_VIEW,
    ).message;
    expect(text).toContain('<iframe id="consent" class="cmp">');
    expect(text).not.toMatch(/SECRET|src=|data-x|cmp-host/);
  });

  it("never names a field by its value or its text", () => {
    const text = toAIFriendlyError(
      log(
        ...resolved,
        '  - <input type="password" id="pw" class="field" value="hunter2-SECRET">hunter2-SECRET</input> intercepts pointer events',
      ),
      "e48",
      IN_VIEW,
    ).message;
    expect(text).toContain('<input id="pw" class="field">');
    expect(text).not.toMatch(/hunter2|SECRET|password/);
  });

  it("leaves out the text of a prompt that names the person, and survives a hostile line", () => {
    const named = toAIFriendlyError(
      log(...resolved, '  - <div id="pm" class="p">Save login for ada@example.com?</div> intercepts pointer events'),
      "e48",
      IN_VIEW,
    ).message;
    expect(named).toContain('<div id="pm" class="p">');
    expect(named).not.toMatch(/ada@example/);
    const started = Date.now();
    toAIFriendlyError(log(...resolved, `  - ${"<a>".repeat(5000)} intercepts pointer events`), "e48");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("cuts a long id, class and text", () => {
    const long = "x".repeat(300);
    const text = toAIFriendlyError(
      log(...resolved, `  - <div id="${long}" class="${long}">${long}</div> intercepts pointer events`),
      "e48",
      IN_VIEW,
    ).message;
    expect(text.length).toBeLessThan(600);
  });

  it("says COVERED without a name when the log names nothing", () => {
    const text = toAIFriendlyError(
      new Error("Element is not receiving pointer events because another element intercepts pointer events"),
      "e1",
      IN_VIEW,
    ).message;
    expect(isCoveredRefusal(text)).toBe(true);
    expect(text).toContain("covered by another element");
  });

  it("says an element that stays outside the viewport cannot be reached where it is, and gives no scroll advice", () => {
    // Playwright has already scrolled by the time it logs this, so telling the agent to scroll is a loop.
    const below = { box: { x: 100, y: 5000, width: 120, height: 40 }, viewport: { width: 1280, height: 720 } };
    const text = toAIFriendlyError(OFF_SCREEN_LOG, "e48", below).message;
    expect(isCoveredRefusal(text)).toBe(false);
    expect(text).toMatch(/cannot be reached where it is/);
    expect(text).toMatch(/choose a different element/);
    expect(text).not.toMatch(/Scroll it|scroll its container|Dismiss|\/cover/);
  });

  it("says HIDDEN for an element that is not visible, and keeps the screen-reader advice for it alone", () => {
    const text = toAIFriendlyError(HIDDEN_LOG, "e48").message;
    expect(isCoveredRefusal(text)).toBe(false);
    expect(text).toMatch(/on the page but hidden/);
    expect(text).toMatch(/screen reader/);
    expect(text).toMatch(/choose a different element/);
  });

  it("goes by the last thing the log says: hidden while it animated in, then covered", () => {
    const text = toAIFriendlyError(
      log(
        ...resolved,
        "    - element is not visible",
        "    - retrying click action",
        '    - <div id="pm" class="p">Save?</div> intercepts pointer events',
      ),
      "e48",
      IN_VIEW,
    ).message;
    expect(isCoveredRefusal(text)).toBe(true);
  });

  it("does not offer the screen-reader advice when the log says nothing of why", () => {
    const text = toAIFriendlyError(log(...resolved, "  - waiting for element to be enabled"), "e48").message;
    expect(text).toMatch(/cannot be acted on where it is/);
    expect(text).not.toMatch(/screen reader/);
  });

  it("still says an element that was never found is not found", () => {
    const text = toAIFriendlyError(
      log("  - waiting for locator('aria-ref=e9')", "    - waiting for element to be visible"),
      "e9",
    ).message;
    expect(text).toMatch(/not found or not visible/);
  });

  it("says a wait for text to disappear timed out while still visible, never hidden or covered", () => {
    const waitGoneLog = new Error(
      [
        "locator.waitFor: Timeout 45000ms exceeded.",
        "Call log:",
        "  - waiting for getByText('cached 40 min ago').first() to be hidden",
        "    - locator resolved to visible <li>1500 ms status Status: Ready (cached 40 min ago): queue depth 12</li>",
      ].join("\n"),
    );
    const text = toAIFriendlyError(waitGoneLog, "cached 40 min ago").message;
    expect(isCoveredRefusal(text)).toBe(false);
    expect(text).toContain('Timed out waiting for "cached 40 min ago" to disappear');
    expect(text).toContain("still visible on the page");
    expect(text).not.toMatch(/cannot be acted on|hidden, off screen|covered|ref is good/i);
  });

  it("says a link clipped to a pixel is hidden, though its neighbour is logged as intercepting (skip link)", () => {
    const skipLink = log(
      "  - waiting for locator('aria-ref=e2')",
      '    - locator resolved to <a href="#main" class="skip">Skip to main content</a>',
      "  - attempting click action",
      "    2 \u00d7 waiting for element to be visible, enabled and stable",
      "      - element is visible, enabled and stable",
      "      - scrolling into view if needed",
      "      - done scrolling",
      '      - <a id="home" href="/">Home</a> intercepts pointer events',
    );
    const text = toAIFriendlyError(skipLink, "e2", {
      box: { x: 0, y: 0, width: 1, height: 1 },
      viewport: { width: 1280, height: 720 },
    }).message;
    expect(isCoveredRefusal(text)).toBe(false);
    expect(text).toMatch(/on the page but hidden/);
    expect(text).toMatch(/choose a different element/);
    expect(text).not.toMatch(/Home|Dismiss|\/cover/);
  });

  it("says a link moved to left -9999px is hidden, with no advice to scroll", () => {
    const text = toAIFriendlyError(OFF_SCREEN_LOG, "e48", {
      box: { x: -9999, y: 40, width: 160, height: 20 },
      viewport: { width: 1280, height: 720 },
    }).message;
    expect(text).toMatch(/on the page but hidden/);
    expect(text).toMatch(/choose a different element/);
    expect(text).not.toMatch(/Scroll|scroll/);
  });

  it("says an element with no layout box is hidden", () => {
    const text = toAIFriendlyError(COVERED_LOG, "e48", { box: null }).message;
    expect(isCoveredRefusal(text)).toBe(false);
    expect(text).toMatch(/on the page but hidden/);
  });

  it("never says covered when nobody looked at the element's box: the log alone is a weak signal", () => {
    for (const hints of [undefined, {}, { viewport: { width: 1280, height: 720 } }]) {
      const text = toAIFriendlyError(COVERED_LOG, "e48", hints).message;
      expect(isCoveredRefusal(text)).toBe(false);
      expect(text).toMatch(/cannot be acted on where it is/);
      expect(text).toMatch(/choose a different element/);
      expect(text).not.toMatch(/POST \/cover/);
    }
  });

  it("says an interceptor over an element wholly outside the viewport is not an overlay to dismiss", () => {
    const text = toAIFriendlyError(COVERED_LOG, "e48", {
      box: { x: 100, y: 4000, width: 120, height: 40 },
      viewport: { width: 1280, height: 720 },
    }).message;
    expect(isCoveredRefusal(text)).toBe(false);
  });
});

describe("which boxes only a screen reader reaches", () => {
  it.each([
    [null, true],
    [{ x: 0, y: 0, width: 1, height: 1 }, true],
    [{ x: 0, y: 0, width: 2, height: 2 }, true],
    [{ x: -9999, y: 10, width: 200, height: 30 }, true],
    [{ x: 10, y: -5000, width: 200, height: 30 }, true],
    [{ x: 0, y: 0, width: 1, height: 40 }, false],
    [{ x: -20, y: 10, width: 200, height: 30 }, false],
    [{ x: 200, y: 300, width: 120, height: 40 }, false],
  ])("%j -> %s", (box, expected) => {
    expect(isScreenReaderOnlyBox(box)).toBe(expected);
  });

  it("classifies by the last log state and the box, and is careful without a box", () => {
    const real = { box: { x: 200, y: 300, width: 120, height: 40 }, viewport: { width: 1280, height: 720 } };
    expect(classifyBlocked({ log: "covered", hints: real })).toBe("covered");
    expect(classifyBlocked({ log: "covered" })).toBe("unknown");
    expect(classifyBlocked({ log: "off-screen", hints: real })).toBe("unreachable");
    expect(classifyBlocked({ log: "off-screen" })).toBe("unreachable");
    expect(classifyBlocked({ log: "hidden" })).toBe("hidden");
  });
});
