/**
 * The organisation pop-up in a real browser: the map button's pop-up over a fake gateway (ui/dev-cards/
 * gallery-org-popup.tsx), beside a stand-in for the asking chat. It checks what jsdom cannot: the content is there
 * and nothing is empty or broken, there are no console errors, only what `arc.needs` lists reaches Needs you (fifty
 * waiting journal entries do not), a tap answers through the operator inbox and the answered card then leaves, a card
 * built to break holds its layout, the titles open their chats with no Open button anywhere (25 Nov 2026), and the two
 * rules of 21:51 and 21:52: the screen never moves under input (a typed answer, a search, a pointer over the rows),
 * and a row that is added, removed or reordered is animated, except under reduced motion.
 *
 * With ORG_SHOTS_DIR set, each state is shot there. From ui/:
 *
 *   ORG_SHOTS_DIR=/tmp/org-shots npx playwright test --project=chromium org-popup.spec.ts
 */
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-org-popup.html";
const SHOTS = process.env.ORG_SHOTS_DIR;
/** The refresh window is 1.5 s: past it, a held update has certainly been read. */
const PAST_REFRESH_MS = 2_200;
/** A live change is read at most one refresh window after the last read, then drawn: sample past both. */
const SAMPLE_MS = 3_200;

async function shoot(page: Page, name: string): Promise<void> {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

function watchConsole(page: Page): string[] {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(`pageerror: ${error}`));
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") problems.push(`${message.type()}: ${message.text()}`);
  });
  return problems;
}

async function open(page: Page, query = ""): Promise<void> {
  await page.goto(`${GALLERY}${query}`);
  await expect(page.getByTestId("org-popup")).toBeVisible();
  await expect(page.getByText("Merge #178 into main?")).toBeVisible();
}

const box = async (page: Page, selector: string) => {
  const found = await page.locator(selector).first().boundingBox();
  if (!found) throw new Error(`${selector} has no box`);
  return found;
};

/** Sample a row's opacity and vertical place on every frame until `ms` have passed. */
async function sampleRow(page: Page, rowId: string, ms: number): Promise<Array<{ t: number; opacity: number; top: number; style: string } | null>> {
  return page.evaluate(
    ({ id, duration }) =>
      new Promise((resolve) => {
        const out: Array<{ t: number; opacity: number; top: number; style: string } | null> = [];
        const start = performance.now();
        const tick = () => {
          const el = document.querySelector(`[data-org-row="${id}"]`);
          out.push(el ? { t: Math.round(performance.now() - start), opacity: Number(getComputedStyle(el).opacity), top: Math.round(el.getBoundingClientRect().top * 10) / 10, style: el.getAttribute("style") ?? "" } : null);
          if (performance.now() - start < duration) requestAnimationFrame(tick);
          else resolve(out);
        };
        requestAnimationFrame(tick);
      }),
    { id: rowId, duration: ms },
  );
}

test.use({ viewport: { width: 1280, height: 860 } });

test("opens with its content present, nothing empty, and no console errors", async ({ page }) => {
  const problems = watchConsole(page);
  await open(page);
  const popup = page.getByTestId("org-popup");
  await expect(popup.getByText("Needs you · 3")).toBeVisible();
  await expect(popup.getByRole("button", { name: "Merge", exact: true })).toBeVisible();
  await expect(popup.getByTestId("org-need").filter({ hasText: "Merge #178 into main?" }).getByTestId("org-need-context")).toContainText("I recommend Merge");
  await expect(popup.getByTestId("org-need-deadline").first()).toContainText("Expires");
  await expect(popup.getByText("Recent chats")).toBeVisible();
  await expect(popup.getByTestId("org-recent-row").first()).toBeVisible();
  expect(await popup.getByTestId("org-tree-row").count()).toBeGreaterThanOrEqual(5);
  await expect(popup.getByTestId("org-popup-summary")).toHaveText("4 running · 3 need you · 2 waiting · 1 failed");
  await expect(popup.getByRole("button", { name: /Open full map/ })).toBeVisible();
  // Every row names someone, and the faces loaded.
  for (const name of await popup.getByTestId("org-tree-row").locator("b").allTextContents()) expect(name.trim()).not.toBe("");
  expect(await popup.locator("img").evaluateAll((imgs) => imgs.filter((img) => !(img as HTMLImageElement).complete).length)).toBe(0);
  await shoot(page, "01-desktop-open");
  expect(problems).toEqual([]);
});

test("scrolled down, the recent chats and the organisation tree are there, and the tree is latest-only", async ({ page }) => {
  await open(page);
  const tree = page.getByRole("tree");
  await tree.scrollIntoViewIfNeeded();
  await expect(page.getByTestId("org-recent-row").first()).toBeAttached();
  const rows = page.getByTestId("org-tree-row");
  await expect(rows.first()).toContainText("Mai");
  await expect(rows.first()).toContainText("Briefing the UI manager");
  await expect(page.getByTestId("org-tree-row").filter({ hasText: "Lint failed" })).toHaveAttribute("data-state", "failed");
  await page.getByRole("button", { name: "Hide the team of Mai" }).click();
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId("org-tree-row").first()).toContainText("+5");
  await page.getByRole("button", { name: "Show the team of Mai" }).click();
  await expect(rows).toHaveCount(6);
  await shoot(page, "01c-scrolled-to-the-organisation");
});

test("with nothing waiting the tree and the recent chats lead", async ({ page }) => {
  await page.goto(`${GALLERY}?empty=1`);
  await expect(page.getByTestId("org-popup")).toBeVisible();
  await expect(page.getByTestId("org-need")).toHaveCount(0);
  await expect(page.getByTestId("org-recent-row").first()).toBeVisible();
  await shoot(page, "01d-nothing-waiting");
});

test("the search box stays where it is while the results change under it", async ({ page }) => {
  await open(page);
  const before = await box(page, 'input[type="search"]');
  const search = page.getByLabel("Search the organisation");
  await search.fill("building");
  await expect(page.getByTestId("org-search-row")).toHaveCount(1);
  expect(await box(page, 'input[type="search"]')).toEqual(before);
  await search.fill("zzz");
  await expect(page.getByText("Nothing matches")).toBeVisible();
  expect(await box(page, 'input[type="search"]')).toEqual(before);
});

test("the dark theme reads as well", async ({ page }) => {
  const problems = watchConsole(page);
  await open(page, "?theme=dark");
  await expect(page.getByTestId("org-need").first()).toBeVisible();
  await shoot(page, "01b-desktop-open-dark");
  expect(problems).toEqual([]);
});

test("journal waiting entries never reach Needs you: fifty of them leave it out, wait under a closed Waiting on others, and the footer agrees", async ({ page }) => {
  const problems = watchConsole(page);
  await page.goto(`${GALLERY}?plain=50&empty=1`);
  const popup = page.getByTestId("org-popup");
  await expect(popup).toBeVisible();
  const toggle = popup.getByRole("button", { name: "Waiting on others · 50" });
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(popup.getByText(/^Needs you/)).toHaveCount(0);
  await expect(popup.getByTestId("org-need")).toHaveCount(0);
  await expect(popup.getByTestId("org-waiting-row")).toHaveCount(0);
  await expect(popup.getByTestId("org-popup-summary")).toHaveText("4 running · 50 waiting · 1 failed");
  await shoot(page, "08-fifty-plain-waiting-needs-you-empty");
  await toggle.click();
  await expect(popup.getByTestId("org-waiting-row")).toHaveCount(50);
  await expect(popup.getByLabel(/Your answer to/)).toHaveCount(0);
  await shoot(page, "08b-waiting-on-others-open");
  expect(problems).toEqual([]);
});

test("the questions stay in Needs you beside fifty journal entries, which wait under Waiting on others", async ({ page }) => {
  const problems = watchConsole(page);
  await page.goto(`${GALLERY}?plain=50`);
  const popup = page.getByTestId("org-popup");
  await expect(popup.getByText("Needs you · 3")).toBeVisible();
  await expect(popup.getByTestId("org-need")).toHaveCount(3);
  await expect(popup.getByRole("button", { name: "Waiting on others · 52" })).toHaveAttribute("aria-expanded", "false");
  await expect(popup.getByTestId("org-popup-summary")).toHaveText("4 running · 3 need you · 52 waiting · 1 failed");
  await shoot(page, "08c-questions-beside-fifty-plain-entries");
  expect(problems).toEqual([]);
});

test("a tap on a choice answers through the operator inbox; the card says Answered, then leaves with a fade while the cards below close up", async ({ page }) => {
  const problems = watchConsole(page);
  await open(page);
  const popup = page.getByTestId("org-popup");
  const card = popup.getByTestId("org-need").filter({ hasText: "Release v0.4.12 to every tenant now?" });
  await expect(card).toHaveAttribute("data-urgency", "critical");
  await expect(card.getByTestId("org-need-context")).toContainText("With no answer by 18:00 I do not release");
  await shoot(page, "03a-critical-question");
  const below = await box(page, '[data-org-row="need:req-reviewer"]');
  // The pointer stays over the card: the person's own answer moves it, so the pointer does not hold its leaving.
  await card.getByRole("button", { name: "Wait for Sam's go" }).click();
  const leaving = sampleRow(page, "need:req-release", SAMPLE_MS);
  await expect(card.getByTestId("org-need-answered")).toContainText("Answered: Wait for Sam's go");
  expect(await page.evaluate(() => window.orgGallery.answers)).toEqual([{ requestId: "req-release", answer: "Wait for Sam's go", via: "in-app" }]);
  await expect(page.getByTestId("asking-chat")).toContainText("Wait for Sam's go");
  await expect(popup.getByText("Needs you · 2")).toBeVisible();
  await shoot(page, "03b-answered");
  const frames = await leaving;
  const seen = frames.filter(Boolean) as Array<{ opacity: number }>;
  // It said Answered at full opacity for a moment, faded, and is gone.
  expect(seen.filter((frame) => frame.opacity === 1).length).toBeGreaterThan(10);
  expect(seen.some((frame) => frame.opacity > 0 && frame.opacity < 1)).toBe(true);
  expect(frames[frames.length - 1]).toBeNull();
  await expect(popup.getByText("Release v0.4.12 to every tenant now?")).toHaveCount(0);
  expect((await box(page, '[data-org-row="need:req-reviewer"]')).y).toBeLessThan(below.y);
  await shoot(page, "03b2-answered-card-left");
  expect(problems).toEqual([]);
});

test("an answered card does not leave while the person types in another card's box, so that box never moves; it leaves when they are done", async ({ page }) => {
  await open(page);
  const popup = page.getByTestId("org-popup");
  const input = page.getByLabel(/Your answer to Merge #178/);
  await input.click();
  await input.fill("Merge after the standup");
  // The card above is answered by a click from script, which leaves the focus in the box, so the hold is tested
  // whatever the runner's speed. Its Answered line is shorter than its choices, so the cards below rise to it first.
  const release = popup.getByTestId("org-need").filter({ hasText: "Release v0.4.12" });
  await release.getByRole("button", { name: "Wait for Sam's go" }).evaluate((button) => (button as HTMLElement).click());
  await expect(release.getByTestId("org-need-answered")).toBeVisible();
  await expect(input).toBeFocused();
  await page.waitForTimeout(500);
  const before = await box(page, '[data-org-row="need:req-merge"]');
  // Past the moment the card says Answered: it would have left by now, and it waits.
  await page.waitForTimeout(PAST_REFRESH_MS);
  await expect(popup.getByText("Release v0.4.12 to every tenant now?")).toBeVisible();
  expect(await box(page, '[data-org-row="need:req-merge"]')).toEqual(before);
  await expect(input).toHaveValue("Merge after the standup");
  await shoot(page, "03e-answered-card-waits-while-typing");
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await expect(popup.getByText("Release v0.4.12 to every tenant now?")).toHaveCount(0);
  await expect(input).toHaveValue("Merge after the standup");
});

test("a question's title shows it is a link on hover and opens the asking chat on Enter, and no Open the chat button is left in the pop-up", async ({ page }) => {
  await open(page);
  const popup = page.getByTestId("org-popup");
  await popup.getByRole("button", { name: /Waiting on others/ }).click();
  const names = await popup.getByRole("button").evaluateAll((buttons) => buttons.map((button) => (button.getAttribute("aria-label") ?? button.textContent ?? "").trim()));
  expect(names.filter((name) => /^open\b/i.test(name))).toEqual(["Open full map"]);
  const title = popup.getByTestId("org-need-title").filter({ hasText: "Merge #178 into main?" });
  await title.hover();
  expect(await title.evaluate((element) => getComputedStyle(element).textDecorationLine)).toContain("underline");
  await shoot(page, "03f-question-title-hover");
  await title.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("org-popup")).toHaveCount(0);
});

test("a tree row's title opens its chat, and the rest of the row opens and closes its team", async ({ page }) => {
  await open(page);
  const popup = page.getByTestId("org-popup");
  const rows = popup.getByTestId("org-tree-row");
  const count = await rows.count();
  expect(count).toBeGreaterThan(1);
  // The face of the first row is not its title: a click there closes its team and opens no chat.
  await rows.first().locator("img").click();
  await expect(rows).toHaveCount(1);
  await rows.first().locator("img").click();
  await expect(rows).toHaveCount(count);
  await expect(page.getByTestId("org-popup")).toBeVisible();
  await rows.first().getByTestId("org-tree-title").click();
  await expect(page.getByTestId("org-popup")).toHaveCount(0);
});

test("a question with no choices is answered in the person's own words", async ({ page }) => {
  await open(page);
  const card = page.getByTestId("org-need").filter({ hasText: "Who should review the vault migration" });
  // No choices: the row holds Explain more alone (Frank, 26 Nov 2026).
  await expect(card.getByRole("group", { name: "Choices" }).getByRole("button")).toHaveText(["Explain more"]);
  await card.getByLabel(/Your answer to/).fill("Ada, please");
  await card.getByRole("button", { name: "Send" }).click();
  await expect(card.getByTestId("org-need-answered")).toContainText("Answered: Ada, please");
  expect(await page.evaluate(() => window.orgGallery.answers)).toEqual([{ requestId: "req-reviewer", answer: "Ada, please", via: "in-app" }]);
});

test("an answer the runtime refuses says why in the card's words, and the card stays answerable", async ({ page }) => {
  await page.goto(`${GALLERY}?refuse=already_answered`);
  await expect(page.getByTestId("org-popup")).toBeVisible();
  const card = page.getByTestId("org-need").filter({ hasText: "Merge #178 into main?" });
  await card.getByRole("button", { name: "Merge", exact: true }).click();
  await expect(card.getByRole("status")).toHaveText("This question has been answered already.");
  await expect(card.getByTestId("org-need-answered")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Hold" })).toBeEnabled();
  expect(await page.evaluate(() => window.orgGallery.answers)).toEqual([]);
  await shoot(page, "03c-answer-refused");
});

test("a card built to break holds: HTML stays text, twelve choices fold behind a count, and long labels are cut inside it", async ({ page }) => {
  const problems = watchConsole(page);
  await page.goto(`${GALLERY}?stress=1`);
  await expect(page.getByTestId("org-popup")).toBeVisible();
  const card = page.getByTestId("org-need").filter({ hasText: "Option 1" });
  await expect(card).toBeVisible();
  // HTML in the asker's words makes no element; their Markdown is read (A-1126-29), so a bold word may be <strong>.
  expect(await card.locator("b, i, img, a, script, [onerror]").count()).toBe(0);
  await expect(card.getByTestId("org-need-context")).toContainText("<i>I recommend waiting.</i>");
  // Three choices and a counted "9 more", then Explain more; opened, all twelve and "Show fewer" (Frank, 26 Nov 2026).
  const choices = card.getByRole("group", { name: "Choices" }).getByRole("button");
  await expect(choices).toHaveText(["Option 1", "Option 2", "Option 3", "9 more", "Explain more"]);
  await card.getByRole("button", { name: "9 more" }).click();
  await expect(choices).toHaveCount(14);
  const spill = await card.evaluate((element) => {
    const edge = element.getBoundingClientRect().right;
    return [...element.querySelectorAll("button, p, h4, input")].filter((el) => el.getBoundingClientRect().right > edge + 1).map((el) => (el.textContent ?? "").slice(0, 40));
  });
  expect(spill).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shoot(page, "03d-stress-question");
  expect(problems).toEqual([]);
});

test("the recommended choice comes first and highlighted, and Explain more asks the chat without answering", async ({ page }) => {
  const problems = watchConsole(page);
  await open(page);
  const card = page.getByTestId("org-need").filter({ hasText: "Release v0.4.12" });
  const choices = card.getByRole("group", { name: "Choices" }).getByRole("button");
  await expect(choices).toHaveText(["Wait for Sam's go", "Release now", "Explain more"]);
  await expect(choices.first()).toHaveAttribute("data-recommended", "true");
  await expect(choices.first()).toHaveAccessibleName("Recommended: Wait for Sam's go");
  await shoot(page, "03e-recommended-first");
  await card.getByRole("button", { name: "Explain more" }).click();
  await expect(card.getByTestId("org-need-actions-asked")).toHaveText("Asked to explain");
  await expect(card.getByTestId("org-need-answered")).toHaveCount(0);
  expect(await page.evaluate(() => window.orgGallery.explains)).toEqual(["req-release"]);
  expect(await page.evaluate(() => window.orgGallery.answers)).toEqual([]);
  await shoot(page, "03f-asked-to-explain");
  expect(problems).toEqual([]);
});

test("typing an answer: the box holds still while a live update arrives, and the update applies when the person is done", async ({ page }) => {
  const problems = watchConsole(page);
  await open(page);
  const input = page.getByLabel(/Your answer to Merge #178/);
  await input.click();
  await input.fill("Merge after the standup");
  const selector = '[data-testid="org-need"] input';
  const before = await box(page, selector);
  const cardBefore = await box(page, '[data-testid="org-need"]');
  const readsBefore = await page.evaluate(() => window.orgGallery.reads.tree);
  await shoot(page, "04a-typing-before-the-update");

  await page.evaluate(() => window.orgGallery.addQuestion("A newer question arrives while you type"));
  await page.waitForTimeout(PAST_REFRESH_MS);
  // The update was read, and it is waiting: nothing moved, nothing was lost.
  expect(await page.evaluate(() => window.orgGallery.reads.tree)).toBeGreaterThan(readsBefore);
  await expect(page.getByTestId("org-popup-summary")).toHaveText("New activity, shown when you finish");
  expect(await box(page, selector)).toEqual(before);
  expect(await box(page, '[data-testid="org-need"]')).toEqual(cardBefore);
  await expect(input).toHaveValue("Merge after the standup");
  await expect(page.getByText("A newer question arrives while you type")).toHaveCount(0);
  await shoot(page, "04b-typing-after-the-update-held");

  // Done typing: it applies, and the new row is animated in.
  const arriving = sampleRow(page, "need:req-9", 700);
  // Done typing: the box loses focus and the pointer leaves the rows, as it does when a person turns to something else.
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.mouse.move(5, 5);
  await expect(page.getByText("A newer question arrives while you type")).toBeVisible();
  const frames = await arriving;
  const seen = frames.filter(Boolean) as Array<{ opacity: number; top: number }>;
  expect(seen.some((frame) => frame.opacity > 0 && frame.opacity < 1)).toBe(true);
  expect(seen[seen.length - 1].opacity).toBe(1);
  console.log("arrival frames (t ms, opacity, top px):", JSON.stringify(frames.filter(Boolean).filter((_, i) => i % 3 === 0).slice(0, 10)));
  await shoot(page, "04c-update-applied-after-blur");
  expect(problems).toEqual([]);
});

test("a question that is answered elsewhere leaves with a fade while the cards below close up", async ({ page }) => {
  await open(page);
  await page.mouse.move(5, 5);
  const leaving = sampleRow(page, "need:req-merge", SAMPLE_MS);
  await page.evaluate(() => window.orgGallery.removeQuestion("Merge #178 into main?"));
  const frames = await leaving;
  const seen = frames.filter(Boolean) as Array<{ opacity: number }>;
  expect(seen.some((frame) => frame.opacity > 0 && frame.opacity < 1)).toBe(true);
  expect(frames[frames.length - 1]).toBeNull();
  await expect(page.getByText("Merge #178 into main?")).toHaveCount(0);
  await shoot(page, "05-question-left");
});

test("a reordered row slides to its place instead of jumping", async ({ page }) => {
  await open(page);
  await page.mouse.move(5, 5);
  const row = "tree:agent:manager:chat:ui-manager";
  const sliding = sampleRow(page, row, SAMPLE_MS);
  const topBefore = (await box(page, `[data-org-row="${row}"]`)).y;
  await page.evaluate(() => window.orgGallery.swapRows());
  const frames = (await sliding).filter(Boolean) as Array<{ top: number }>;
  const settled = frames[frames.length - 1].top;
  expect(settled).not.toBe(topBefore);
  // It was seen between where it started and where it settled: a slide, not a jump.
  expect(frames.some((frame) => frame.top !== topBefore && frame.top !== settled)).toBe(true);
});

test.describe("reduced motion", () => {
  test("rows appear and move at once", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page);
    expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
    await page.mouse.move(5, 5);
    const arriving = sampleRow(page, "need:req-9", SAMPLE_MS);
    await page.evaluate(() => window.orgGallery.addQuestion("Arrives at once"));
    const seen = (await arriving).filter(Boolean) as Array<{ opacity: number }>;
    expect(seen.length).toBeGreaterThan(0);
    const notSettled = seen.filter((frame) => frame.opacity !== 1);
    console.log("arrival frames not at opacity 1:", notSettled.length, "of", seen.length, JSON.stringify(notSettled.slice(0, 2)));
    expect(notSettled).toEqual([]);
  });
});

test("search: the results hold still while a live update arrives, and Escape ends the search", async ({ page }) => {
  const problems = watchConsole(page);
  await open(page);
  const search = page.getByLabel("Search the organisation");
  await search.click();
  await search.fill("building");
  const row = page.getByTestId("org-search-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Building the org pop-up");
  const before = await box(page, '[data-testid="org-search-row"]');
  await shoot(page, "06a-search");

  await page.evaluate(() => window.orgGallery.setAdaLine("Reviewing the answer buttons"));
  await page.waitForTimeout(PAST_REFRESH_MS);
  await expect(row).toContainText("Building the org pop-up");
  expect(await box(page, '[data-testid="org-search-row"]')).toEqual(before);
  await expect(search).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  await expect(page.getByTestId("org-popup")).toBeVisible();
  await expect(page.getByText("Reviewing the answer buttons")).toBeVisible();
  expect(problems).toEqual([]);
});

test("the pointer over the rows holds updates too", async ({ page }) => {
  await open(page);
  const body = await box(page, '[data-testid="org-popup-body"]');
  await page.mouse.move(body.x + body.width / 2, body.y + 120);
  const first = await box(page, '[data-testid="org-tree-row"]');
  await page.evaluate(() => window.orgGallery.addQuestion("Waits behind the pointer"));
  await page.waitForTimeout(PAST_REFRESH_MS);
  await expect(page.getByText("Waits behind the pointer")).toHaveCount(0);
  expect(await box(page, '[data-testid="org-tree-row"]')).toEqual(first);
  await page.mouse.move(5, 5);
  await expect(page.getByText("Waits behind the pointer")).toBeVisible();
});

test("Full map closes the pop-up and goes to the map", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /Open full map/ }).click();
  await expect(page.getByTestId("org-popup")).toHaveCount(0);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test("the pop-up is the bottom sheet, with nothing off the right edge", async ({ page }) => {
    const problems = watchConsole(page);
    await open(page);
    await expect(page.locator("[data-responsive-sheet]")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const sheet = await box(page, "[data-responsive-sheet]");
    expect(sheet.x).toBeGreaterThanOrEqual(0);
    expect(sheet.x + sheet.width).toBeLessThanOrEqual(390 + 1);
    expect(sheet.y + sheet.height).toBeGreaterThan(800);
    await expect(page.getByTestId("org-need-context").first()).toBeVisible();
    // A choice's label wraps, it is never cut by the card's edge, and nothing in a card spills past it.
    const spill = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="org-need"]')].flatMap((card) => {
        const edge = card.getBoundingClientRect().right;
        return [...card.querySelectorAll("button, p, h4, input")].filter((el) => el.getBoundingClientRect().right > edge + 1).map((el) => el.textContent);
      }),
    );
    expect(spill).toEqual([]);
    await shoot(page, "07-phone-sheet");
    expect(problems).toEqual([]);
  });
});
