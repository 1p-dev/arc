/**
 * The status corner in a narrow page column, measured in a real browser: where the full corner has no room beside the
 * page's own buttons at the top left it is search and the bell alone, so it covers neither those buttons nor the chat
 * list's title row (`components/shell/corner-room.ts` reckons the room, and this holds its numbers to the real widths).
 *
 * Gateway-agnostic: the shell gallery (`ui/dev-cards/gallery-shell.tsx`) and, for the Dashboard, the header-clearance
 * gallery, both served by the config's web server. CORNER_SHOTS_DIR, when set, takes pictures.
 */
import { expect, test, type Page } from "@playwright/test";
import { hitsUnderCorner } from "./header-clearance-probe.mjs";

const LISTS = [
  { name: "the list at 320", query: "&state=pinned&list=320" },
  { name: "the list at 420", query: "&state=pinned&list=420" },
  { name: "the list hidden", query: "&state=hidden" },
];

async function open(page: Page, width: number, query: string, state: "visible" | "attached" = "visible") {
  await page.setViewportSize({ width, height: 900 });
  // The first load compiles the gallery on demand.
  await page.goto(`/dev-cards/gallery-shell.html?controls=0${query}`, { timeout: 120_000 });
  await page.locator("[data-shell-corner-root]").waitFor({ state, timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(900);
}

/** Runs in the page: the corner's form, whether it stands inside the column, and what of the shell's it lies on. */
function look() {
  const box = (el: Element) => el.getBoundingClientRect();
  const root = document.querySelector("[data-shell-corner-root]")!;
  const column = box(document.querySelector("[data-shell-page-column]")!);
  const targets = {
    pencil: "[data-sidebar-new-chat-pencil]",
    "sidebar toggle": "[data-sidebar-toggle]",
    "the chat's buttons": '[data-testid="chat-header-controls"]',
    "the new chat's gear": '[data-testid="new-chat-controls"]',
  };
  const covered: string[] = [];
  const found: string[] = [];
  for (const [name, selector] of Object.entries(targets)) {
    const el = document.querySelector(selector);
    if (!el || box(el).width === 0) continue;
    found.push(name);
    const a = box(el);
    const b = box(root);
    if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0) covered.push(name);
  }
  const controls = Array.from(root.children).filter(
    (el) => !el.hasAttribute("data-shell-corner-page-slot") || el.childElementCount > 0,
  ).length;
  return { mode: root.getAttribute("data-shell-corner-mode"), inColumn: box(root).left >= column.left, column: column.width, covered, found, controls };
}

for (const width of [768, 820, 1024]) {
  for (const { name, query } of LISTS) {
    test(`at ${width}, ${name}, the corner covers no button`, async ({ page }) => {
      await open(page, width, `&page=chat${query}`);
      const seen = await page.evaluate(look);
      expect(seen.found).toContain("the chat's buttons");
      if (!query.includes("hidden")) expect(seen.found).toEqual(expect.arrayContaining(["pencil", "sidebar toggle"]));
      expect(seen.covered).toEqual([]);
      expect(seen.inColumn).toBe(true);
      if (process.env.CORNER_SHOTS_DIR && width !== 820) {
        const list = query.split("=").pop();
        for (const theme of ["light", "dark"]) {
          await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
          await page.waitForTimeout(300);
          await page.screenshot({ path: `${process.env.CORNER_SHOTS_DIR}/${width}-${list}-${theme}.png` });
        }
      }
    });
  }
}

test("with room it is full, and on the way down it gives way before it covers anything, once", async ({ page }) => {
  await open(page, 1440, "&page=chat&state=pinned&list=320");
  expect((await page.evaluate(look)).mode).toBe("full");
  const modes: string[] = [];
  for (let width = 1200; width >= 768; width -= 6) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(40);
    const seen = await page.evaluate(look);
    expect(seen.covered, `window ${width}, column ${seen.column}`).toEqual([]);
    expect(seen.inColumn, `window ${width}, column ${seen.column}`).toBe(true);
    if (modes.at(-1) !== seen.mode) modes.push(seen.mode!);
  }
  // Under 900px the readouts lose their suffixes, but this column is far too narrow by then for that to bring it back.
  expect(modes).toEqual(["full", "bell"]);
});

test("a widget ticked with no room for it leaves the menu open, and the corner gives way when that closes", async ({ page }) => {
  await open(page, 1100, "&page=chat&state=pinned&list=320");
  expect((await page.evaluate(look)).mode).toBe("full");
  await page.locator("[data-shell-corner-chevron]").click();
  const tokens = page.locator('[data-shell-corner-menu-item="tokens"]');
  await tokens.click();
  await expect(tokens).toHaveAttribute("aria-checked", "true");
  await page.waitForTimeout(300);
  await expect(tokens).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-shell-corner-root]")).toHaveAttribute("data-shell-corner-mode", "bell");
  await expect(page.locator("[data-shell-corner-search]")).toBeFocused();
  expect((await page.evaluate(look)).covered).toEqual([]);
});

test("a call's badge beside the chat's buttons is left clear too", async ({ page }) => {
  await open(page, 1200, "&page=chat&state=hidden&call=1");
  for (let width = 1000; width >= 768; width -= 6) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(40);
    const seen = await page.evaluate(look);
    expect(seen.covered, `window ${width}, column ${seen.column}`).toEqual([]);
  }
});

test("it keeps one form from its first frame to the last while a narrow chat loads", async ({ page }) => {
  await page.addInitScript(() => {
    const forms: string[] = [];
    (window as unknown as { cornerForms: string[] }).cornerForms = forms;
    const frame = () => {
      const form = document.querySelector("[data-shell-corner-root]")?.getAttribute("data-shell-corner-mode");
      if (form && forms.at(-1) !== form) forms.push(form);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  await open(page, 820, "&page=chat&state=pinned&list=320");
  expect(await page.evaluate(() => (window as unknown as { cornerForms: string[] }).cornerForms)).toEqual(["bell"]);
});

for (const width of [768, 820, 1024]) {
  test(`on the new-chat page at ${width} the gear stays clear`, async ({ page }) => {
    // Under 1024px on the new-chat page the ribbon holds Inbox and the corner has no room for the full set, so it is empty.
    const emptyCorner = width < 1024;
    await open(page, width, "&page=new&state=pinned&list=320", emptyCorner ? "attached" : "visible");
    const seen = await page.evaluate(look);
    if (emptyCorner) expect(seen.controls).toBe(0);
    expect(seen.found).toContain("the new chat's gear");
    expect(seen.covered).toEqual([]);
    expect(seen.inColumn).toBe(true);
  });

  test(`on the Dashboard at ${width} nothing is drawn under the corner`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/dev-cards/gallery-header-clearance.html?route=${encodeURIComponent("/dashboard")}`, { timeout: 120_000 });
    await page.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
    await page.waitForTimeout(1200);
    const { corner, hits } = await page.evaluate(hitsUnderCorner);
    expect(corner).toBeGreaterThanOrEqual(1);
    expect(hits).toEqual([]);
    expect((await page.evaluate(look)).inColumn).toBe(true);
  });
}
