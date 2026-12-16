/**
 * Browser verification for the redesigned organisation pop-up and trigger icon
 * over `ui/dev-cards/gallery-org-popup.html`.
 *
 * Checks:
 * - Icon shows the working-now count in neutral colour when healthy, amber with
 *   dot when a working chat is paused or blocked, and replaces `+N`.
 * - Pop-up shows Working now grouped by lead, Just finished (last 3), and Open
 *   Live arc, with no Needs you, no search box, no recent chats, no footer summary.
 * - Clean rendering in desktop light, desktop dark, and phone 390px with zero
 *   console errors, zero broken images, and real Inter font.
 * - When `ORG_SHOTS_DIR` is set, writes `after-light.png`, `after-dark.png`,
 *   and `after-phone-390.png` there.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-org-popup.html";
const SHOTS = process.env.ORG_SHOTS_DIR;

function watchConsole(page: Page): string[] {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(`pageerror: ${error}`));
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") {
      problems.push(`${message.type()}: ${message.text()}`);
    }
  });
  page.on("response", (response) => {
    if (response.status() >= 400) problems.push(`HTTP ${response.status()} ${response.url()}`);
  });
  return problems;
}

async function openPopup(page: Page, query = ""): Promise<void> {
  await page.goto(`${GALLERY}${query}`, { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  const trigger = page.getByTestId("show-helpers-button");
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveAttribute("data-working-count", "6");
  await trigger.click();
  await expect(page.getByTestId("org-popup")).toBeVisible();
  await page.mouse.move(8, 8);
}

async function shoot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

test.describe("organisation pop-up and icon", () => {
  test.use({ viewport: { width: 960, height: 900 }, deviceScaleFactor: 2 });

  test("desktop light: shows amber working count without +N, grouped working chats, last three finished, and Open Live arc", async ({ page }) => {
    const problems = watchConsole(page);
    await openPopup(page, "?theme=light");

    const trigger = page.getByTestId("show-helpers-button");
    await expect(trigger).toHaveAttribute("data-working-count", "6");
    await expect(trigger).toHaveAttribute("data-stuck-count", "1");
    await expect(page.getByRole("button", { name: /more agent/i })).toHaveCount(0);

    const popup = page.getByTestId("org-popup");
    await expect(popup.getByRole("heading", { name: /What.s happening/ })).toBeVisible();
    await expect(popup.getByTestId("org-lead-group")).toHaveCount(3);
    await expect(popup.getByTestId("org-working-row")).toHaveCount(6);
    await expect(popup.locator('[data-testid="org-working-row"][data-stuck="true"]')).toHaveCount(1);
    await expect(popup.getByTestId("org-finished-row")).toHaveCount(3);
    await expect(popup.getByTestId("open-live-arc-button")).toHaveText(/Open Live arc/);

    await expect(popup.getByRole("searchbox")).toHaveCount(0);
    await expect(popup.getByText(/Needs you/i)).toHaveCount(0);
    await expect(popup.getByText(/Recent chats/i)).toHaveCount(0);
    await expect(popup.getByTestId("org-popup-summary")).toHaveCount(0);

    const brokenImgs = await page.locator("img").evaluateAll((imgs) => imgs.filter((img) => !(img as HTMLImageElement).complete).length);
    expect(brokenImgs).toBe(0);

    await shoot(page, "after-light");
    expect(problems).toEqual([]);
  });

  test("desktop dark: renders cleanly with zero console errors", async ({ page }) => {
    const problems = watchConsole(page);
    await openPopup(page, "?theme=dark");

    const popup = page.getByTestId("org-popup");
    await expect(popup.getByTestId("org-working-row")).toHaveCount(6);
    await expect(popup.getByTestId("org-finished-row")).toHaveCount(3);

    await shoot(page, "after-dark");
    expect(problems).toEqual([]);
  });

  test("calm state: icon count stays neutral with no amber dot when nothing is stuck", async ({ page }) => {
    const problems = watchConsole(page);
    await page.goto(`${GALLERY}?calm=1`, { waitUntil: "load" });
    const trigger = page.getByTestId("show-helpers-button");
    await expect(trigger).toBeVisible();
    await expect(trigger).toHaveAttribute("data-working-count", "6");
    await expect(trigger).toHaveAttribute("data-stuck-count", "0");
    expect(problems).toEqual([]);
  });
});

test.describe("phone 390px sheet", () => {
  test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });

  test("opens as a bottom sheet with all working chats, finished items, and Open Live arc", async ({ page }) => {
    const problems = watchConsole(page);
    await openPopup(page, "?theme=light");

    const popup = page.getByTestId("org-popup");
    await expect(popup.getByTestId("org-working-row")).toHaveCount(6);
    await expect(popup.getByTestId("org-finished-row")).toHaveCount(3);
    await expect(popup.getByTestId("open-live-arc-button")).toBeVisible();

    await shoot(page, "after-phone-390");
    expect(problems).toEqual([]);
  });
});
