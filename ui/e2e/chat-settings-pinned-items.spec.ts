/**
 * The chat settings modal's Pinned items section in a real browser (operator, 2026-11-13: "where is the pins
 * management list?"). It has two pages, Pinned and Add ("pinned is split into what's pinned, and adding new pins",
 * 8a9ec56782): Pinned lists the chat's files and texts in the order the model reads them, with each one's size and
 * the total, then its skills and tools, and removes one; Add takes a file picked from the chat's workspace or a text.
 * A path the runtime refuses is said in its words; Escape closes the file list and not the dialog; past 64 KB the
 * page says so; a read-only chat sees the list and changes nothing; on a 390px phone nothing runs past the sheet.
 *
 * Gateway-agnostic: the page is the chat settings gallery (ui/dev-cards/gallery-chat-settings.tsx) opened on a page
 * (`?settings=pinned` or `?settings=pinned/add`), whose pins stand-in (gallery-chat-settings-pins.ts) answers `pins.*`
 * and `workspace.files.search` in the runtime's shapes. With PINNED_SHOTS_DIR set, the last test shoots the pages
 * light and dark, on a desktop and at 390px. From ui/:
 *
 *   npx playwright test --project=chromium chat-settings-pinned-items.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-chat-settings.html";

/** The section's two pages: what is pinned (the section's address alone), and the form that adds to it. */
const PAGES = {
  pinned: { settings: "pinned", heading: "Files and texts" },
  add: { settings: "pinned/add", heading: "Add an item" },
} as const;

async function openTab(page: Page, query: Record<string, string> = {}, which: keyof typeof PAGES = "pinned"): Promise<Locator> {
  await page.goto(`${GALLERY}?${new URLSearchParams({ settings: PAGES[which].settings, ...query })}`);
  const dialog = page.locator("[data-chat-settings-dialog]");
  await expect(dialog.getByRole("heading", { name: PAGES[which].heading })).toBeVisible({ timeout: 60_000 });
  return dialog;
}

/** Go to the section's other page, by its button in the page strip under the title. */
async function goTo(dialog: Locator, which: keyof typeof PAGES): Promise<void> {
  const label = which === "add" ? "Add" : "Pinned";
  await dialog.getByRole("navigation", { name: "Pinned items pages" }).getByRole("button", { name: label, exact: true }).click();
  await expect(dialog.getByRole("heading", { name: PAGES[which].heading })).toBeVisible();
}

/**
 * Opened from the address, focus lands on the open tab with no press before it, which the browser shows with the
 * keyboard's ring; a person opens the modal with a press, which leaves none. The shots press the title and then the
 * open tab, as chat-settings-layout.spec.ts does.
 */
async function pressAsAPointerDoes(dialog: Locator): Promise<void> {
  await dialog.locator("h2").first().click();
  await dialog.locator("[role=tab][aria-selected=true]").click();
}

const rowIds = (list: Locator) => list.locator("[data-pinned-item]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-pinned-item")));
const section = (dialog: Locator, name: string) => dialog.locator("section").filter({ has: dialog.page().getByRole("heading", { name, exact: true }) });

test.use({ viewport: { width: 1280, height: 860 } });

test("lists the files and texts in the order the model reads them, with sizes and the total, then the skills and tools", async ({ page }) => {
  const dialog = await openTab(page);
  await expect(dialog.getByRole("tab", { name: "Pinned items", selected: true })).toBeVisible();
  const files = section(dialog, "Files and texts");
  expect(await rowIds(files)).toEqual(["file:3fa1c2d0", "text:9b2e7a11", "file:c40d5e8f"]);
  expect(await rowIds(section(dialog, "Skills and tools"))).toEqual(["skill:writing-style", "tool:web_fetch"]);
  await expect(files.locator('[data-pinned-item="file:3fa1c2d0"] [data-pinned-size]')).toHaveText("2.1 KB");
  await expect(files.locator('[data-pinned-item="file:3fa1c2d0"]')).toContainText("Added by Arc coordinator");
  // 2,150 + 86 + 4,404 bytes of files and text, and the skill's 3,180; the tool counts towards nothing.
  await expect(dialog.locator("[data-pinned-total]")).toHaveText("Total 9.6 KB of 150 KB");
});

test("adds a file picked from the workspace, then removes it, and the list and total follow", async ({ page }) => {
  const dialog = await openTab(page, {}, "add");
  const field = dialog.getByRole("combobox", { name: "File path" });
  await field.click();
  await field.fill("style");
  await dialog.getByRole("option", { name: "notes/style-guide.md" }).click();
  await expect(field).toHaveValue("notes/style-guide.md");
  await expect(dialog.getByRole("listbox")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Add file" }).click();

  // The Add page says what the add did and the total it came to, and clears the field for the next one.
  await expect(dialog.locator("[data-pinned-status]")).toHaveText(/^Added\./);
  await expect(dialog.locator("[data-pinned-total]")).toHaveText("Total 15.6 KB of 150 KB");
  await expect(field).toHaveValue("");

  await goTo(dialog, "pinned");
  const files = section(dialog, "Files and texts");
  await expect.poll(() => rowIds(files)).toEqual(["file:3fa1c2d0", "text:9b2e7a11", "file:c40d5e8f", "file:10000001"]);
  await expect(dialog.locator("[data-pinned-total]")).toHaveText("Total 15.6 KB of 150 KB");

  await dialog.getByRole("button", { name: "Remove notes/style-guide.md" }).click();
  await expect.poll(() => rowIds(files)).toEqual(["file:3fa1c2d0", "text:9b2e7a11", "file:c40d5e8f"]);
  await expect(dialog.locator("[data-pinned-status]")).toHaveText(/^Removed notes\/style-guide\.md\..*The agent is not told\.$/);
  await expect(dialog.locator("[data-pinned-total]")).toHaveText("Total 9.6 KB of 150 KB");
  // The keyboard stays in the list: on the row now last, in place of the one removed.
  await expect(page.locator(":focus")).toHaveAccessibleName("Remove notes/brief.md");
});

test("a path outside the workspace is refused in the runtime's words, and what was typed stays", async ({ page }) => {
  const dialog = await openTab(page, {}, "add");
  const field = dialog.getByRole("combobox", { name: "File path" });
  await field.fill("../secrets.md");
  await field.press("Enter");
  await expect(dialog.locator("[data-pinned-problem]")).toHaveText('"../secrets.md" has an empty, "." or ".." segment.');
  await expect(field).toHaveValue("../secrets.md");
  await goTo(dialog, "pinned");
  expect(await rowIds(section(dialog, "Files and texts"))).toHaveLength(3);
});

test("Escape closes the list of files and leaves the dialog open; with no list, Escape closes the dialog", async ({ page }) => {
  const dialog = await openTab(page, {}, "add");
  const field = dialog.getByRole("combobox", { name: "File path" });
  await field.click();
  await field.fill("time");
  await expect(dialog.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("listbox")).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(field).toHaveValue("time");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("past 64 KB the total turns to the warning's tone and the tab says why it matters", async ({ page }) => {
  const dialog = await openTab(page, { pins: "heavy" });
  await expect(dialog.locator("[data-pinned-total]")).toHaveAttribute("data-past-warning", "true");
  await expect(dialog.locator("[data-pinned-total]")).toHaveText("Total 69.2 KB of 150 KB");
  await expect(dialog.locator("[data-pinned-warning]")).toContainText("past 64 KB. All of it is given to the model again after every compaction");
});

test("adds a text", async ({ page }) => {
  const dialog = await openTab(page, { pins: "empty" });
  await expect(dialog.getByText(/Nothing is pinned to this chat yet/)).toBeVisible();
  await goTo(dialog, "add");
  await dialog.getByRole("radio", { name: "Text" }).click();
  await dialog.getByRole("textbox", { name: "Text" }).fill("Keep the kiln log in metric.");
  await dialog.getByRole("button", { name: "Add text" }).click();
  await expect(dialog.locator("[data-pinned-status]")).toHaveText(/^Added\./);
  await goTo(dialog, "pinned");
  const files = section(dialog, "Files and texts");
  await expect(files.locator("[data-pinned-item]")).toHaveCount(1);
  await expect(files.locator("[data-pinned-item]")).toContainText("Keep the kiln log in metric.");
  await expect(files.locator("[data-pinned-item]")).toContainText("Added by you");
});

test("a read-only chat sees the list and has no way to add or remove", async ({ page }) => {
  const dialog = await openTab(page, { readonly: "1" });
  expect(await rowIds(section(dialog, "Files and texts"))).toHaveLength(3);
  await expect(dialog.getByRole("button", { name: /^Remove/ })).toHaveCount(0);
  await expect(dialog.getByRole("heading", { name: "Add an item" })).toHaveCount(0);
  await expect(dialog.getByRole("combobox")).toHaveCount(0);
});

test("shows the Before compaction badge, toggles it on existing items, and sets it when adding", async ({ page }) => {
  const dialog = await openTab(page);
  const directive = dialog.locator('[data-pinned-item="file:3fa1c2d0"]');
  await expect(directive.locator('[data-pinned-trigger-badge="pre-compaction"]')).toHaveText("Before compaction");
  const directiveSwitch = directive.getByRole("switch", { name: "Remind before compaction for arc/DIRECTIVE.md" });
  await expect(directiveSwitch).toHaveAttribute("aria-checked", "true");
  await directiveSwitch.click();
  await expect(directiveSwitch).toHaveAttribute("aria-checked", "false");
  await expect(directive.locator('[data-pinned-trigger-badge="pre-compaction"]')).toHaveCount(0);

  await goTo(dialog, "add");
  await dialog.getByRole("combobox", { name: "File path" }).fill("docs/glossary.md");
  const addToggle = dialog.getByRole("switch", { name: "Remind before compaction" });
  await addToggle.click();
  await expect(addToggle).toHaveAttribute("aria-checked", "true");
  await dialog.getByRole("button", { name: "Add file" }).click();
  await expect(dialog.locator("[data-pinned-status]")).toHaveText(/^Added\./);
  await expect(addToggle).toHaveAttribute("aria-checked", "false");

  await goTo(dialog, "pinned");
  const glossary = dialog.locator("[data-pinned-item]").filter({ hasText: "docs/glossary.md" });
  await expect(glossary.locator('[data-pinned-trigger-badge="pre-compaction"]')).toHaveText("Before compaction");
});

test.describe("on a 390px phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("nothing runs past the sheet, and a long path wraps inside its row", async ({ page }) => {
    const dialog = await openTab(page, { pins: "heavy" });
    const panel = dialog.getByRole("tabpanel");
    const overflow = await panel.evaluate((node) => node.scrollWidth - node.clientWidth);
    expect(overflow, "the tab scrolls only down").toBeLessThanOrEqual(0);
    const sheet = await dialog.boundingBox();
    for (const row of await dialog.locator("[data-pinned-item]").all()) {
      const box = await row.boundingBox();
      expect(box && sheet && box.x + box.width <= sheet.x + sheet.width + 0.5, "the row fits the sheet").toBe(true);
    }
    const long = dialog.locator('[data-pinned-item="file:77aa0b19"]');
    expect((await long.boundingBox())?.height ?? 0, "the long path wraps onto more lines").toBeGreaterThan(60);
    // The remove button keeps a finger's reach of about 44px on a touch screen, which the emulation must give.
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), "the phone has a coarse pointer").toBe(true);
    const reach = await dialog
      .getByRole("button", { name: "Remove arc/DIRECTIVE.md" })
      .evaluate((button) => button.querySelector("span[aria-hidden]")?.getBoundingClientRect().height ?? 0);
    expect(reach).toBeGreaterThanOrEqual(44);
  });
});

test("shots: light and dark, on a desktop and a 390px phone", async ({ browser }) => {
  const dir = process.env.PINNED_SHOTS_DIR;
  test.skip(!dir, "set PINNED_SHOTS_DIR to shoot the pages");
  test.slow(); // two themes, two sizes, three pages each
  for (const theme of ["light", "dark"]) {
    for (const [name, viewport] of [
      ["desktop", { width: 1280, height: 860 }],
      ["phone", { width: 390, height: 844 }],
    ] as const) {
      const context = await browser.newContext({ viewport, ...(name === "phone" ? { hasTouch: true, isMobile: true } : {}) });
      const page = await context.newPage();
      const dialog = await openTab(page, { theme });
      await pressAsAPointerDoes(dialog);
      await page.waitForTimeout(400);
      await dialog.screenshot({ path: path.join(dir as string, `pinned-items-${name}-${theme}.png`) });
      // The Add page, on its own address, with the file picker open on a desktop.
      const adding = await openTab(page, { theme }, "add");
      await pressAsAPointerDoes(adding);
      await page.waitForTimeout(400);
      await adding.screenshot({ path: path.join(dir as string, `pinned-items-add-${name}-${theme}.png`) });
      if (name === "desktop") {
        const field = adding.getByRole("combobox", { name: "File path" });
        await field.click();
        await field.fill("time");
        await expect(adding.getByRole("option").first()).toBeVisible();
        await adding.getByRole("tabpanel").evaluate((node) => node.scrollTo({ top: node.scrollHeight }));
        await page.waitForTimeout(250);
        await adding.screenshot({ path: path.join(dir as string, `pinned-items-picker-${theme}.png`) });
        const readOnly = await openTab(page, { theme, readonly: "1" });
        await pressAsAPointerDoes(readOnly);
        await page.waitForTimeout(400);
        await readOnly.screenshot({ path: path.join(dir as string, `pinned-items-readonly-${theme}.png`) });
      }
      await context.close();
    }
  }
});
