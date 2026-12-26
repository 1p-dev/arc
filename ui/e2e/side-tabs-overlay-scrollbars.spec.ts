import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * Browser proof for Arc-DOM side-tab overlay scrollbars with classic space-taking native scrollbars enabled
 * (`ignoreDefaultArgs: ["--hide-scrollbars"]`, `--disable-features=OverlayScrollbar`):
 *
 * - Verifies a native-scrollbar probe really reserves horizontal room (> 0px) so the 0px checks are genuine.
 * - Covers the new views: Flowdown info panel (`.fd-flow-info`, `max-height`), Flowdown questions list
 *   (`.fd-questions`, `max-height`), folder list (`WorkspaceExplorer`), and Word file (`DocxViewer`).
 * - Covers existing `QuietScroller` views to guard against regressions from the flex-col/flex-auto change:
 *   long Markdown, code (`CodeViewer` vertical + `LineHighlightView` both vertical & horizontal), plain text,
 *   spreadsheet (`XlsxViewer` both vertical & horizontal + horizontal sheet strip), and the Markdown editor.
 * - Covers short content: a short Markdown file and a two-entry folder still fill the tab's full height.
 * - Saves mid-scroll after-pictures under `ui/test-results/` for folder (1280 light/dark, 390 dark), Word file (1280
 *   light/dark), and flow info (1280 light/dark).
 */

test.use({
  launchOptions: {
    args: ["--disable-features=OverlayScrollbar"],
    ignoreDefaultArgs: ["--hide-scrollbars"],
  },
});

const GALLERY = "/dev-cards/gallery-side-tabs-scrollbars.html";
const TEST_RESULTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "test-results");

type GalleryTab =
  | "folder"
  | "folder-short"
  | "word"
  | "flow"
  | "markdown"
  | "markdown-short"
  | "markdown-editor"
  | "code"
  | "code-highlight"
  | "text"
  | "xlsx";

async function openTab(page: Page, opts: { tab: GalleryTab; theme: "light" | "dark"; width: number; height: number }) {
  await page.setViewportSize({ width: opts.width, height: opts.height });
  const qs = new URLSearchParams({ tab: opts.tab, theme: opts.theme });
  await page.goto(`${GALLERY}?${qs.toString()}`, { timeout: 120_000 });
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
}

/** Proves headless Chromium really draws a space-taking classic scrollbar when `scrollbar-none` is NOT applied. */
async function assertClassicNativeScrollbarAvailable(page: Page) {
  const nativeBarWidth = await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;top:-9999px;left:-9999px;width:120px;height:60px;overflow-y:scroll;";
    probe.innerHTML = '<div style="height:240px;"></div>';
    document.body.appendChild(probe);
    const width = probe.offsetWidth - probe.clientWidth;
    probe.remove();
    return width;
  });
  expect(nativeBarWidth).toBeGreaterThan(0);
}

/** Measures the exact rendered bounding box of a text substring inside a container (e.g. the final line of a `<pre>`). */
async function textRangeBoundingBox(
  container: Locator,
  needle: string,
): Promise<{ x: number; y: number; width: number; height: number } | null> {
  return container.evaluate((el, text) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      const idx = node.data.indexOf(text);
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + text.length);
        const rect = range.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }
    }
    return null;
  }, needle);
}

/**
 * Checks that `scroller` overflows vertically, reserves 0px for a native scrollbar, scrolls to the end with `lastItem`
 * (or the exact text range `lastText` inside it) inside both `scroller` and `clipContainer`, and shows an overlay
 * scrollbar thumb when scrolled.
 */
async function assertScrollsToEndWithoutNativeBar(
  scroller: Locator,
  lastItem: Locator,
  clipContainer: Locator,
  overlayTrack: Locator,
  lastText?: string,
) {
  const metrics = await scroller.evaluate((el) => {
    const style = getComputedStyle(el);
    const borderX = Number.parseFloat(style.borderLeftWidth || "0") + Number.parseFloat(style.borderRightWidth || "0");
    return {
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      nativeBarRoom: Math.round(el.offsetWidth - el.clientWidth - borderX),
    };
  });
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight + 80);
  expect(metrics.nativeBarRoom).toBe(0);

  await scroller.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(50);

  const [scrollerBox, clipBox, lastBox] = await Promise.all([
    scroller.boundingBox(),
    clipContainer.boundingBox(),
    lastText ? textRangeBoundingBox(lastItem, lastText) : lastItem.boundingBox(),
  ]);
  expect(scrollerBox).not.toBeNull();
  expect(clipBox).not.toBeNull();
  expect(lastBox).not.toBeNull();

  expect(lastBox!.y).toBeGreaterThanOrEqual(scrollerBox!.y - 2);
  expect(lastBox!.y + lastBox!.height).toBeLessThanOrEqual(scrollerBox!.y + scrollerBox!.height + 2);
  expect(lastBox!.y + lastBox!.height).toBeLessThanOrEqual(clipBox!.y + clipBox!.height + 2);

  await expect(overlayTrack).toBeVisible();
  await expect
    .poll(() => overlayTrack.evaluate((el) => Number.parseFloat(getComputedStyle(el).opacity)))
    .toBeGreaterThan(0.5);
}

/** Checks horizontal overflow, 0px native bottom bar room, horizontal scroll to the right end, and X overlay thumb. */
async function assertScrollsSidewaysWithoutNativeBar(
  scroller: Locator,
  rightmostItem: Locator,
  overlayTrackX: Locator,
) {
  const metrics = await scroller.evaluate((el) => {
    const style = getComputedStyle(el);
    const borderY = Number.parseFloat(style.borderTopWidth || "0") + Number.parseFloat(style.borderBottomWidth || "0");
    return {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      nativeBottomBarRoom: Math.round(el.offsetHeight - el.clientHeight - borderY),
    };
  });
  expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth + 80);
  expect(metrics.nativeBottomBarRoom).toBe(0);

  await scroller.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
  });
  await expect.poll(() => scroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(50);

  const [scrollerBox, itemBox] = await Promise.all([scroller.boundingBox(), rightmostItem.boundingBox()]);
  expect(scrollerBox).not.toBeNull();
  expect(itemBox).not.toBeNull();
  expect(itemBox!.x + itemBox!.width).toBeLessThanOrEqual(scrollerBox!.x + scrollerBox!.width + 2);

  await expect(overlayTrackX).toBeVisible();
  await expect
    .poll(() => overlayTrackX.evaluate((el) => Number.parseFloat(getComputedStyle(el).opacity)))
    .toBeGreaterThan(0.5);
}

test("flow info panel and questions list scroll to the end inside max-height panels, take no native bar room, and scroll buttons away with text", async ({
  page,
}) => {
  await mkdir(TEST_RESULTS_DIR, { recursive: true });

  for (const theme of ["light", "dark"] as const) {
    await openTab(page, { tab: "flow", theme, width: 1280, height: 800 });
    await assertClassicNativeScrollbarAvailable(page);

    // 1. Questions list (.fd-questions) is open by default with 24 Q1 items.
    const questionsPanel = page.locator(".fd-questions");
    const questionsScroller = page.locator(".fd-questions-list");
    const lastQuestion = page.getByText("Question 24: Final sign-off check.");
    await expect(questionsPanel).toBeVisible({ timeout: 30_000 });
    await expect(lastQuestion).toBeAttached();

    const questionsOverlay = questionsPanel.locator('[data-overlay-scrollbar][data-axis="y"]');
    await assertScrollsToEndWithoutNativeBar(questionsScroller, lastQuestion, questionsPanel, questionsOverlay);

    // 2. Open the About tab (.fd-flow-info) with 28 paragraphs + final note.
    await page.locator("button.fd-tb-tab", { hasText: "About" }).click();
    const infoPanel = page.locator(".fd-flow-info");
    const infoScroller = page.locator(".fd-flow-info-scroll");
    const lastInfoLine = page.getByText("Final note: Archive the signed summary.");
    await expect(infoPanel).toBeVisible({ timeout: 10_000 });
    await expect(lastInfoLine).toBeAttached();

    const infoOverlay = infoPanel.locator('[data-overlay-scrollbar][data-axis="y"]');
    await assertScrollsToEndWithoutNativeBar(infoScroller, lastInfoLine, infoPanel, infoOverlay);

    // Top-right buttons scroll away with the heading instead of floating over scrolled text.
    const [scrollerBox, closeBox] = await Promise.all([
      infoScroller.boundingBox(),
      infoPanel.locator(".fd-flow-info-close").boundingBox(),
    ]);
    expect(scrollerBox).not.toBeNull();
    expect(closeBox).not.toBeNull();
    expect(closeBox!.y + closeBox!.height).toBeLessThanOrEqual(scrollerBox!.y + 2);

    // Scroll mid-way so the overlay thumb is clearly visible and save the after-picture.
    await infoScroller.evaluate((el) => {
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 2);
    });
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(TEST_RESULTS_DIR, `side-tab-flow-info-1280-${theme}.png`) });
  }
});

const FOLDER_SHOTS: ReadonlyArray<{ theme: "light" | "dark"; width: number; height: number; file: string }> = [
  { theme: "light", width: 1280, height: 800, file: "side-tab-folder-1280-light.png" },
  { theme: "dark", width: 1280, height: 800, file: "side-tab-folder-1280-dark.png" },
  { theme: "dark", width: 390, height: 844, file: "side-tab-folder-390-dark.png" },
];

for (const shot of FOLDER_SHOTS) {
  test(`folder list scrolls to the end with no native bar room (${shot.width} ${shot.theme})`, async ({ page }) => {
    await mkdir(TEST_RESULTS_DIR, { recursive: true });
    await openTab(page, { tab: "folder", theme: shot.theme, width: shot.width, height: shot.height });
    await assertClassicNativeScrollbarAvailable(page);

    const lastRow = page.getByText("40-final-checklist.md");
    await expect(lastRow).toBeAttached({ timeout: 30_000 });

    const section = page.locator('[data-side-tab="folder"]');
    const scroller = section.locator(".scrollbar-none.overflow-y-auto").first();
    const overlayTrack = section.locator('[data-overlay-scrollbar][data-axis="y"]').first();

    await assertScrollsToEndWithoutNativeBar(scroller, lastRow, section, overlayTrack);

    await scroller.evaluate((el) => {
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 2);
    });
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(TEST_RESULTS_DIR, shot.file) });
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`Word file scrolls to the end with no native bar room (1280 ${theme})`, async ({ page }) => {
    await mkdir(TEST_RESULTS_DIR, { recursive: true });
    await openTab(page, { tab: "word", theme, width: 1280, height: 800 });
    await assertClassicNativeScrollbarAvailable(page);

    const lastParagraph = page.getByText("Final paragraph: End of release notes.");
    await expect(lastParagraph).toBeAttached({ timeout: 30_000 });

    const section = page.locator('[data-side-tab="word"]');
    const scroller = section.locator(".scrollbar-none.overflow-auto").first();
    const overlayTrack = section.locator('[data-overlay-scrollbar][data-axis="y"]').first();

    await assertScrollsToEndWithoutNativeBar(scroller, lastParagraph, section, overlayTrack);

    await scroller.evaluate((el) => {
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 2);
    });
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(TEST_RESULTS_DIR, `side-tab-word-1280-${theme}.png`) });
  });
}

test("existing QuietScroller file views (Markdown, code both directions, plain text, spreadsheet, Markdown editor) scroll to the end with no native bar room", async ({
  page,
}) => {
  // 1. Long Markdown file
  await openTab(page, { tab: "markdown", theme: "light", width: 1280, height: 800 });
  await assertClassicNativeScrollbarAvailable(page);
  const mdSection = page.locator('[data-side-tab="markdown"]');
  const mdLast = page.getByText("Final markdown line: End of document.");
  await expect(mdLast).toBeAttached({ timeout: 30_000 });
  await assertScrollsToEndWithoutNativeBar(
    mdSection.locator(".scrollbar-none.overflow-auto").first(),
    mdLast,
    mdSection,
    mdSection.locator('[data-overlay-scrollbar][data-axis="y"]').first(),
  );

  // 2a. Long code file in CodeViewer (vertical scroll)
  await openTab(page, { tab: "code", theme: "dark", width: 1280, height: 800 });
  const codeSection = page.locator('[data-side-tab="code"]');
  const codeLast = codeSection.getByText("end-of-code-file");
  await expect(codeSection.getByTitle("Copy")).toBeVisible({ timeout: 30_000 });
  await expect(codeLast).toBeAttached({ timeout: 30_000 });
  await assertScrollsToEndWithoutNativeBar(
    codeSection.locator(".scrollbar-none.overflow-auto").first(),
    codeLast,
    codeSection,
    codeSection.locator('[data-overlay-scrollbar][data-axis="y"]').first(),
  );

  // 2b. Long code file in LineHighlightView (both directions: vertical outer QuietScroller + horizontal inner QuietScroller)
  await openTab(page, { tab: "code-highlight", theme: "dark", width: 1280, height: 800 });
  const hlSection = page.locator('[data-side-tab="code-highlight"]');
  const hlLast = page.getByText("end-of-code-file");
  await expect(hlLast).toBeAttached({ timeout: 30_000 });
  const hlVerticalScroller = hlSection.locator(".scrollbar-none.overflow-y-auto").first();
  await assertScrollsToEndWithoutNativeBar(
    hlVerticalScroller,
    hlLast,
    hlSection,
    hlSection.locator('[data-overlay-scrollbar][data-axis="y"]').first(),
  );
  await hlVerticalScroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  await assertScrollsSidewaysWithoutNativeBar(
    hlSection.locator(".scrollbar-none.overflow-x-auto").first(),
    page.getByText("WIDE_CODE_END_TOKEN"),
    hlSection.locator('[data-overlay-scrollbar][data-axis="x"]').first(),
  );

  // 3. Long plain text file (<pre> renders all lines in one text node; measure the exact final-line text range).
  await openTab(page, { tab: "text", theme: "light", width: 1280, height: 800 });
  const textSection = page.locator('[data-side-tab="text"]');
  const finalPlainLine = "Final plain text line: Complete.";
  const textPre = textSection.locator("pre[data-source-text]");
  await expect(textPre).toContainText(finalPlainLine, { timeout: 30_000 });
  await assertScrollsToEndWithoutNativeBar(
    textSection.locator(".scrollbar-none.overflow-auto").first(),
    textPre,
    textSection,
    textSection.locator('[data-overlay-scrollbar][data-axis="y"]').first(),
    finalPlainLine,
  );

  // 4. Long + wide multi-sheet spreadsheet (both directions on table + horizontal sheet strip)
  await openTab(page, { tab: "xlsx", theme: "light", width: 1280, height: 800 });
  const xlsxSection = page.locator('[data-side-tab="xlsx"]');
  const finalCell = page.getByText("FINAL_CELL_R60_C18");
  await expect(finalCell).toBeAttached({ timeout: 30_000 });
  const tableScroller = xlsxSection.locator(".scrollbar-none.overflow-auto").first();
  await assertScrollsToEndWithoutNativeBar(
    tableScroller,
    finalCell,
    xlsxSection,
    xlsxSection.locator('[data-overlay-scrollbar][data-axis="y"]').first(),
  );
  await assertScrollsSidewaysWithoutNativeBar(
    tableScroller,
    finalCell,
    tableScroller.locator("..").locator('[data-overlay-scrollbar][data-axis="x"]').first(),
  );
  // Multi-sheet tab strip also scrolls horizontally with no native bottom bar.
  const sheetStrip = xlsxSection.locator(".scrollbar-none.overflow-x-auto").first();
  await assertScrollsSidewaysWithoutNativeBar(
    sheetStrip,
    page.getByRole("button", { name: "Archive_Sheet_12" }),
    sheetStrip.locator("..").locator('[data-overlay-scrollbar][data-axis="x"]').first(),
  );

  // 5. Long Markdown editor
  await openTab(page, { tab: "markdown-editor", theme: "light", width: 1280, height: 800 });
  const editorSection = page.locator('[data-side-tab="markdown-editor"]');
  const editorLast = page.getByText("Final markdown line: End of document.");
  await expect(editorLast).toBeAttached({ timeout: 30_000 });
  await assertScrollsToEndWithoutNativeBar(
    editorSection.locator(".scrollbar-none.overflow-auto").first(),
    editorLast,
    editorSection,
    editorSection.locator('[data-overlay-scrollbar][data-axis="y"]').first(),
  );
});

test("short Markdown file and two-entry folder still fill the tab's full height", async ({ page }) => {
  // 1. Short Markdown file fills the tab content height.
  await openTab(page, { tab: "markdown-short", theme: "light", width: 1280, height: 800 });
  const mdSection = page.locator('[data-side-tab="markdown-short"]');
  await expect(page.getByText("Quick note")).toBeVisible({ timeout: 30_000 });
  const [mdTabBox, mdScrollerBox] = await Promise.all([
    mdSection.locator("[data-tab-content]").boundingBox(),
    mdSection.locator(".scrollbar-none.overflow-auto").first().boundingBox(),
  ]);
  expect(mdTabBox).not.toBeNull();
  expect(mdScrollerBox).not.toBeNull();
  expect(Math.abs(mdScrollerBox!.height - mdTabBox!.height)).toBeLessThanOrEqual(2);

  // 2. Two-entry folder fills the tab content height.
  await openTab(page, { tab: "folder-short", theme: "light", width: 1280, height: 800 });
  const folderSection = page.locator('[data-side-tab="folder-short"]');
  await expect(page.getByText("02-notes.md")).toBeVisible({ timeout: 30_000 });
  const [folderTabBox, folderScrollerBox] = await Promise.all([
    folderSection.locator("[data-tab-content]").boundingBox(),
    folderSection.locator(".scrollbar-none.overflow-y-auto").first().boundingBox(),
  ]);
  expect(folderTabBox).not.toBeNull();
  expect(folderScrollerBox).not.toBeNull();
  expect(Math.abs(folderScrollerBox!.height - folderTabBox!.height)).toBeLessThanOrEqual(4);
});
