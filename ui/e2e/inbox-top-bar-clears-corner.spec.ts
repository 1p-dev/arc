import { expect, test, type Page } from "@playwright/test";
import { hitsUnderCorner } from "./header-clearance-probe.mjs";

/**
 * The single-column Inbox entry top bar (`InboxTopBar` with `wrapControls`) clears the floating status corner (the
 * search and Inbox icons at the page column's top right) on desktop widths where an open entry takes the whole page.
 *
 * Renders the real `InboxTopBar` and `InboxControls` inside the header-clearance gallery's real `Layout`
 * (`ui/dev-cards/gallery-inbox-top-bar.tsx`, route `/inbox/top-bar`). In each case, verifies the fixed bar is clear
 * and keeps every button inside the bar, then reverts `padding-right` to the old `0.75rem` inline to prove the probe
 * catches Sleep and "More modes" under the corner without the fix.
 */

const GALLERY = "/dev-cards/gallery-header-clearance.html";
const ROUTE = "/inbox/top-bar";

type Case = {
  label: string;
  width: number;
  sidebarHidden: "0" | "1";
  sidebarWidth: string;
};

const CASES: readonly Case[] = [
  { label: "768 open (272)", width: 768, sidebarHidden: "0", sidebarWidth: "272" },
  { label: "1280 open (272)", width: 1280, sidebarHidden: "0", sidebarWidth: "272" },
  { label: "1400 open (272)", width: 1400, sidebarHidden: "0", sidebarWidth: "272" },
  { label: "1100 closed", width: 1100, sidebarHidden: "1", sidebarWidth: "272" },
];

async function open(page: Page, c: Case) {
  await page.addInitScript(
    ({ hidden, sidebarWidth }) => {
      window.localStorage.setItem("aa:sidebarHidden", hidden);
      window.localStorage.setItem("aa:sidebarWidth", sidebarWidth);
    },
    { hidden: c.sidebarHidden, sidebarWidth: c.sidebarWidth },
  );
  await page.setViewportSize({ width: c.width, height: 900 });
  await page.goto(`${GALLERY}?route=${encodeURIComponent(ROUTE)}`, { timeout: 120_000 });
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
  await page.waitForSelector("[data-inbox-top-bar-row]", { timeout: 30_000 });
  await page.waitForTimeout(800);
}

async function buttonsOutsideBar(page: Page) {
  return page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>("[data-inbox-top-bar-row]");
    if (!bar) {
      return ["missing [data-inbox-top-bar-row]"];
    }
    const barRect = bar.getBoundingClientRect();
    const out: string[] = [];
    for (const button of bar.querySelectorAll("button")) {
      const rect = button.getBoundingClientRect();
      const label = (button.getAttribute("aria-label") || button.textContent || "").trim();
      if (
        rect.width <= 0 ||
        rect.height <= 0 ||
        rect.left < barRect.left - 1 ||
        rect.right > barRect.right + 1 ||
        rect.top < barRect.top - 1 ||
        rect.bottom > barRect.bottom + 1
      ) {
        out.push(
          `${label} (${Math.round(rect.left)}..${Math.round(rect.right)} vs bar ${Math.round(barRect.left)}..${Math.round(barRect.right)})`,
        );
      }
    }
    return out;
  });
}

for (const c of CASES) {
  test(`Inbox top bar at ${c.label} clears the corner with the fix and fails with the old padding`, async ({
    page,
  }) => {
    await open(page, c);

    const sleep = page.getByRole("radio", { name: "Sleep" });
    const moreModes = page.getByRole("button", { name: "More modes" });
    await expect(sleep).toBeVisible();
    await expect(moreModes).toBeVisible();

    const withFix = await page.evaluate(hitsUnderCorner);
    const outside = await buttonsOutsideBar(page);
    expect(withFix.corner).toBeGreaterThanOrEqual(1);
    expect(withFix.hits).toEqual([]);
    expect(outside).toEqual([]);

    // Remove the page's md:pt-14 top offset to prove the controls would sit under the corner without it.
    await page.locator("[data-inbox-top-bar-row]").evaluate((el) => {
      if (el.parentElement) el.parentElement.style.paddingTop = "0px";
    });
    await expect(sleep).toBeVisible();
    await expect(moreModes).toBeVisible();

    const withoutOffset = await page.evaluate(hitsUnderCorner);
    console.log(
      `[inbox-top-bar] ${c.label}: withoutOffset=${JSON.stringify(withoutOffset.hits)} withFix=${JSON.stringify(withFix.hits)} outside=${JSON.stringify(outside)}`,
    );
    expect(withoutOffset.corner).toBeGreaterThanOrEqual(1);
    expect(withoutOffset.hits.some((hit) => hit.includes("Sleep") || hit.includes("More modes"))).toBe(true);
  });
}

test("logs the 768px / 340px-sidebar measurement without failing", async ({ page }) => {
  await open(page, { label: "768 open (340)", width: 768, sidebarHidden: "0", sidebarWidth: "340" });
  const probe = await page.evaluate(hitsUnderCorner);
  const metrics = await page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>("[data-inbox-top-bar-row]");
    const barRect = bar?.getBoundingClientRect();
    const buttons = bar ? [...bar.querySelectorAll("button")].map((b) => b.getBoundingClientRect().right) : [];
    const maxButtonRight = buttons.length > 0 ? Math.max(...buttons) : 0;
    const paddingRight = bar ? getComputedStyle(bar).paddingRight : "";
    const paddingRightPx = Number.parseFloat(paddingRight) || 0;
    return {
      barWidth: barRect ? Math.round(barRect.width) : 0,
      barRight: barRect ? Math.round(barRect.right) : 0,
      maxButtonRight: Math.round(maxButtonRight),
      clearanceShortPx: barRect ? Math.round(maxButtonRight - (barRect.right - paddingRightPx)) : 0,
      barOverflowPx: barRect ? Math.round(maxButtonRight - barRect.right) : 0,
      paddingRight,
    };
  });
  console.log(
    `[inbox-top-bar] 768 open (340) [info-only]: corner=${probe.corner} hits=${JSON.stringify(probe.hits)} metrics=${JSON.stringify(metrics)}`,
  );
});
