/**
 * What `toAIFriendlyError` tells the agent when an element was found and still could not be acted on. The
 * three reasons (covered, off screen, hidden) have three remedies, and Playwright's call log is the only
 * thing that tells them apart. The logs here are what Playwright prints, kept as it prints them.
 */
import { describe, expect, it } from "vitest";
import { COVERED_MARK, isCoveredRefusal, toAIFriendlyError } from "./pw-tools-core.shared.js";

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
    const text = toAIFriendlyError(COVERED_LOG, "e48").message;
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
    ).message;
    expect(text).toContain('<input id="pw" class="field">');
    expect(text).not.toMatch(/hunter2|SECRET|password/);
  });

  it("leaves out the text of a prompt that names the person, and survives a hostile line", () => {
    const named = toAIFriendlyError(
      log(...resolved, '  - <div id="pm" class="p">Save login for ada@example.com?</div> intercepts pointer events'),
      "e48",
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
    ).message;
    expect(text.length).toBeLessThan(600);
  });

  it("says COVERED without a name when the log names nothing", () => {
    const text = toAIFriendlyError(
      new Error("Element is not receiving pointer events because another element intercepts pointer events"),
      "e1",
    ).message;
    expect(isCoveredRefusal(text)).toBe(true);
    expect(text).toContain("covered by another element");
  });

  it("says OFF SCREEN when the element is outside of the viewport, and to scroll", () => {
    const text = toAIFriendlyError(OFF_SCREEN_LOG, "e48").message;
    expect(isCoveredRefusal(text)).toBe(false);
    expect(text).toMatch(/outside the visible area/);
    expect(text).toMatch(/Scroll/);
    expect(text).not.toMatch(/screen reader|Dismiss|\/cover/);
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
});
