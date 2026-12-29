/**
 * The large dialogs' scrollers scroll on the compositor, measured in a real browser at 100 %. There Chrome prefers
 * LCD text to compositing: a scroller whose background is not opaque gets no layer of its own, so every frame of a
 * scroll paints it again, every card, chip and shadow in it. The Add an account cards stuttered so (Frank,
 * 2026-11-15: "scrolling seems to be jerky and weird"); each scroller in the frame now paints the pane's tone and its
 * top fade is a sticky strip, not a mask (chat-settings/frame-layout.ts; ui-performance, "Scrollers").
 *
 * Gateway-agnostic: the Add an account, Chat settings and scrolling window galleries (ui/dev-cards/). From ui/:
 *
 *   npx playwright test --project=chromium dialog-scrollers.spec.ts
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

type Layer = { layerId: string; backendNodeId?: number; width: number; height: number; scrollRects?: Array<{ type: string; rect: { width: number; height: number } }> };

/** What the browser made of a scroller: its paint, whether it has its own compositor layer, and what lies around it. */
async function scrollerFacts(page: Page, scroller: Locator) {
  const styles = await scroller.evaluate((el) => {
    const style = getComputedStyle(el);
    const scrolling = (node: Element) => ["auto", "scroll"].includes(getComputedStyle(node).overflowY);
    let outer = 0;
    for (let node = el.parentElement; node; node = node.parentElement) if (scrolling(node)) outer += 1;
    return {
      overflows: el.scrollHeight > el.clientHeight,
      box: [(el as HTMLElement).offsetWidth, (el as HTMLElement).offsetHeight],
      background: style.backgroundColor,
      mask: style.maskImage || style.webkitMaskImage || "none",
      scrollingAncestors: outer,
    };
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("DOM.getDocument", { depth: 0 });
  // The protocol names a node by a remote object: the scroller is handed to the page's window to get one.
  await scroller.evaluate((el) => ((window as unknown as { __scroller: Element }).__scroller = el));
  const target = await cdp.send("Runtime.evaluate", { expression: "window.__scroller" });
  const { node } = await cdp.send("DOM.describeNode", { objectId: target.result.objectId });
  const layers = await new Promise<Layer[]>((resolve) => {
    cdp.on("LayerTree.layerTreeDidChange", (event) => event.layers && resolve(event.layers as Layer[]));
    void cdp.send("LayerTree.enable").then(() =>
      // A settled page commits nothing: move the scroller a pixel and back so the layer tree is reported.
      scroller.evaluate((el) => {
        el.scrollTop = 1;
        requestAnimationFrame(() => (el.scrollTop = 0));
      }),
    );
    setTimeout(() => resolve([]), 5000);
  });
  // Its scroll layer names it, or (a layer often carries no node) is composited for overflow scrolling at its size.
  const [width, height] = styles.box;
  const sized = (box: { width: number; height: number }) => Math.abs(box.width - width) <= 2 && Math.abs(box.height - height) <= 2;
  let composited = false;
  for (const layer of layers) {
    if (layer.backendNodeId === node.backendNodeId) composited = true;
    else if (sized(layer)) {
      const { compositingReasonIds = [] } = await cdp.send("LayerTree.compositingReasons", { layerId: layer.layerId });
      if (compositingReasonIds.includes("OverflowScrolling")) composited = true;
    }
  }
  // Chrome's own flag for a scroller it has to paint again on every frame of a scroll.
  const repaintsOnScroll = layers.some((layer) => (layer.scrollRects ?? []).some((rect) => rect.type === "RepaintsOnScroll" && sized(rect.rect)));
  await cdp.detach();
  return { ...styles, layers: layers.length, composited, repaintsOnScroll };
}

function expectCompositedScroller(facts: Awaited<ReturnType<typeof scrollerFacts>>) {
  expect(facts.overflows, "the content is longer than the scroller").toBe(true);
  expect(facts.layers, "the layer tree was reported").toBeGreaterThan(0);
  expect(facts.background, "the scroller paints an opaque tone").toMatch(/^rgb\(/);
  expect(facts.mask).toBe("none");
  expect(facts.scrollingAncestors, "nothing around it scrolls too").toBe(0);
  expect(facts.repaintsOnScroll, "Chrome does not paint the scroller again on each frame").toBe(false);
  expect(facts.composited, "the scroller has its own compositor layer").toBe(true);
}

test.describe("the large dialogs scroll on the compositor at 100 %", () => {
  test.use({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });

  test("Add an account: the cards", async ({ page }) => {
    await page.goto("/dev-cards/gallery-add-account.html");
    await page.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
    await page.getByRole("button", { name: "Add account" }).first().click();
    await page.locator("[data-provider-card]").first().waitFor();
    await page.waitForTimeout(400);
    const facts = await scrollerFacts(page, page.locator("[data-add-account-results]").locator(".."));
    expectCompositedScroller(facts);
  });

  test("Chat settings: the open page", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto("/dev-cards/gallery-chat-settings.html?settings=compaction");
    const dialog = page.locator("[data-chat-settings-dialog]");
    await expect(dialog.getByRole("heading", { name: "When to compact" })).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(400);
    const facts = await scrollerFacts(page, dialog.getByRole("tabpanel"));
    expectCompositedScroller(facts);
  });

  // The windows that scroll as a whole: `scrolls` on a dialog and a sheet, one on the card tone, one with its own scroller.
  for (const kind of ["dialog", "sheet", "storage", "reset"]) {
    test(`A window that scrolls as a whole: ${kind}`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 600 });
      await page.goto(`/dev-cards/gallery-scrolling-window.html?window=${kind}`);
      await page.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
      const scroller = page.locator(".scrollbar-none");
      await expect(scroller).toHaveCount(1);
      // A sheet takes 500 ms to come in.
      await page.waitForTimeout(700);
      expectCompositedScroller(await scrollerFacts(page, scroller));
    });
  }
});
