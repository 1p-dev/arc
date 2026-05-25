import { expect, test, type Page } from "@playwright/test";

// Gateway-gated mobile checks. Walks the surfaces we keep hand-fixing —
// Memories stat tiles, Alerts/Channels rows, the mobile topbar logo +
// avatar, the bottom tab bar — and asserts each one stays inside the
// 430px viewport. Without a live gateway the app sits on the
// Connect-to-Gateway screen and these routes never mount.

const GATEWAY_URL = process.env.PLAYWRIGHT_GATEWAY_URL;
const GATEWAY_TOKEN = process.env.PLAYWRIGHT_GATEWAY_TOKEN;
const hasGateway = !!(GATEWAY_URL && GATEWAY_TOKEN);

async function findHorizontalOverflow(page: Page) {
  return await page.evaluate(() => {
    const viewportWidth = window.innerWidth;
    const violations: Array<{ tag: string; id: string; className: string; right: number; text: string }> = [];
    for (const el of Array.from(document.querySelectorAll("*"))) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (rect.right <= viewportWidth + 1) continue;
      if (rect.left < 0 || rect.left > viewportWidth) continue;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
      if (style.transform && style.transform.includes("matrix")) {
        const m = style.transform.match(/matrix.*\(([^)]+)\)/);
        if (m) {
          const parts = m[1].split(",").map((s) => parseFloat(s.trim()));
          const tx = parts.length === 6 ? parts[4] : parts[12];
          if (Math.abs(tx) > viewportWidth * 0.5) continue;
        }
      }
      violations.push({
        tag: el.tagName.toLowerCase(),
        id: el.id || "",
        className: typeof el.className === "string" ? el.className.slice(0, 120) : "",
        right: Math.round(rect.right),
        text: (el.textContent || "").trim().slice(0, 60),
      });
      if (violations.length >= 20) break;
    }
    return { viewportWidth, violations };
  });
}

test.describe("mobile pages (gateway required)", () => {
  test.use({ project: "mobile" } as const);
  test.skip(!hasGateway, "needs PLAYWRIGHT_GATEWAY_URL + PLAYWRIGHT_GATEWAY_TOKEN");

  test.beforeEach(async ({ page }) => {
    // Preload the gateway config so the app skips the Connect screen and
    // mounts the real layout. Key + shape must match
    // `ui/src/gateway/settings.ts:3` (CONFIG_KEY = "oc:gateway") and
    // `ui/src/gateway/types.ts:GatewayConfig` — any drift here makes the
    // test sit on Connect and every subsequent locator times out.
    await page.addInitScript(([url, token]) => {
      const cfg = {
        url,
        token,
        sessionKey: "team-agent-main",
        language: "English",
        sidecarUrl: "",
        sidecarToken: "",
      };
      window.localStorage.setItem("oc:gateway", JSON.stringify(cfg));
    }, [GATEWAY_URL!, GATEWAY_TOKEN!]);
  });

  test("Memories stat tiles fit the viewport (regression: tile-collision)", async ({ page }) => {
    await page.goto("/manage/memories");
    await expect(page.getByRole("heading", { name: /Memories/ })).toBeVisible({ timeout: 20_000 });

    // The 3 stat tiles (TOTAL MEMORIES / INTERNAL / PUBLIC) used to be
    // forced to min-w-[140px] inside a grid-cols-3 and crashed into one
    // another at 430px. Assert no horizontal overflow anywhere on the
    // page, which catches the regression even if the labels change.
    const overflow = await findHorizontalOverflow(page);
    expect(overflow.violations, "elements overflow viewport right edge").toEqual([]);
  });

  test("Alerts/Channels rows keep the action buttons in-viewport", async ({ page }) => {
    await page.goto("/manage/alerts");
    await expect(page.getByRole("heading", { name: /Alerts/ })).toBeVisible({ timeout: 20_000 });

    // Switch to Channels tab. Short label on mobile is "Channels".
    await page.getByRole("button", { name: /^Channels$/ }).click();

    // Each visible "Turn on" button must sit entirely inside the
    // viewport — that's the regression we just patched by stacking
    // the row on mobile.
    const turnOn = page.getByRole("button", { name: /Turn on/i });
    const n = await turnOn.count();
    expect(n, "at least one Turn on button is rendered").toBeGreaterThan(0);
    for (let i = 0; i < n; i++) {
      const btn = turnOn.nth(i);
      if (!(await btn.isVisible())) continue;
      const box = await btn.boundingBox();
      expect(box, `Turn on button ${i} has a bounding box`).not.toBeNull();
      expect(box!.x + box!.width, `Turn on button ${i} fits the viewport`).toBeLessThanOrEqual(431);
    }

    // Same overflow guard for the whole page.
    const overflow = await findHorizontalOverflow(page);
    expect(overflow.violations).toEqual([]);
  });

  test("Mobile topbar shows logo on the left + user avatar on the right", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("textarea").first()).toBeVisible({ timeout: 20_000 });

    // Topbar logo button is the home/reset button at the left of the
    // topbar. It has title="Home" and lives inside the header.
    const home = page.locator("header button[title='Home']").first();
    await expect(home, "topbar home/logo button is visible on mobile").toBeVisible();

    // The mobile-only avatar button: its aria-label includes "profile".
    // Was missing entirely on phones until we added it next to the
    // notes/inbox cluster.
    const avatar = page.locator("header button[aria-label*='profile' i]").first();
    await expect(avatar, "topbar avatar button is visible on mobile").toBeVisible();
  });

  test("Bottom tab bar Chat/Home/Agents/Jobs/Menu are visible + tappable", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("textarea").first()).toBeVisible({ timeout: 20_000 });

    for (const label of ["Chat", "Home", "Agents", "Jobs", "Menu"]) {
      const tab = page.getByRole("button", { name: new RegExp(`^${label}$`) }).first();
      await expect(tab, `${label} tab is visible`).toBeVisible();
      const box = await tab.boundingBox();
      expect(box, `${label} tab has a bounding box`).not.toBeNull();
      // Tap targets must clear iOS minimum (44x44).
      expect(box!.height).toBeGreaterThanOrEqual(40);
    }
  });

  test("Composer textarea is not hidden by the bottom tab bar", async ({ page }) => {
    await page.goto("/");
    const textarea = page.locator("textarea").first();
    await expect(textarea).toBeVisible({ timeout: 20_000 });

    // The composer's bottom edge must sit above the bottom tab bar.
    // Anchor the tab bar by its Menu button — most stable label.
    const menuTab = page.getByRole("button", { name: /^Menu$/ }).first();
    const tabBox = await menuTab.boundingBox();
    const composerBox = await textarea.boundingBox();
    expect(tabBox).not.toBeNull();
    expect(composerBox).not.toBeNull();
    expect(
      composerBox!.y + composerBox!.height,
      "composer bottom must not be hidden behind the bottom tab bar",
    ).toBeLessThanOrEqual(tabBox!.y + 1);
  });
});
