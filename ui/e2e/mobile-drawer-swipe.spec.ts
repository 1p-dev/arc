/**
 * The phone drawer's swipes (lane shell-swipe): a rightward swipe from the left-edge region opens the drawer, a
 * leftward swipe inside the open drawer closes it, and neither costs the page anything under them: a vertical swipe
 * that starts in the region still scrolls the thread, a tap there still reaches the sidebar icon, and no swipe sends
 * the tab back a page. At 320, 390 and 430 wide, with a touch screen.
 *
 * Why it needs a spec: under the region (which takes no hits) the page's touch-action is auto, so Chrome takes the
 * pan for itself and ends the pointer stream with pointercancel after the first move; a pointer-based edge swipe never
 * opened the drawer. Inside the drawer the touch is captured to the row it lands on, and the drawer taking the capture
 * made that row's lostpointercapture bubble up and end the close swipe one move after it locked. Neither shows in
 * jsdom, where events go where they are sent.
 *
 * The gesture is the live check's raw CDP touch (touchStart, moves 16 ms apart, touchEnd), as a finger sends it;
 * Playwright's touchscreen only taps. Gateway-agnostic: the page is the shell-phone gallery with the real drawer
 * (ui/dev-cards/gallery-shell-phone.tsx, `?drawer=1`: SidebarToggle, MobileSidebarDrawer and the real Sidebar over
 * the shell gallery's stand-in gateway). From a lane worktree, serve it and point the run at it as
 * mobile-thread-bands.spec.ts describes:
 *
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:<port> PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test --project=mobile mobile-drawer-swipe.spec.ts
 */
import { expect, test, type CDPSession, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-shell-phone.html?thread=long&drawer=1";
const PHONES = [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
  { width: 430, height: 932 },
] as const;

type Point = [number, number];
type Box = { x: number; y: number; width: number; height: number };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function swipe(cdp: CDPSession, from: Point, to: Point, steps = 6) {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from[0], y: from[1] }] });
  for (let i = 1; i <= steps; i += 1) {
    await sleep(16);
    const x = Math.round(from[0] + ((to[0] - from[0]) * i) / steps);
    const y = Math.round(from[1] + ((to[1] - from[1]) * i) / steps);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

async function tap(cdp: CDPSession, at: Point) {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at[0], y: at[1] }] });
  await sleep(40);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

/** The gallery with a page behind it in the tab's history, so a swipe taken for the back gesture shows as a navigation. */
async function open(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.goto("/__before");
  await page.goto(GALLERY);
  await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
  await expect(page.locator("textarea").first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  // The thread settles at its end after its first layout.
  await sleep(800);
  const cdp = await page.context().newCDPSession(page);
  const edge = (await page.locator("[data-mobile-navigation-swipe-edge]").boundingBox()) as Box;
  expect(edge, "the edge region is on the page").toBeTruthy();
  return { cdp, edge, url: page.url() };
}

const drawer = (page: Page) => page.locator("[data-mobile-navigation-drawer]");

/** The thread's scroll viewport: the scroller under the middle of the screen. */
async function threadScrollTop(page: Page): Promise<number> {
  return page.evaluate(() => {
    for (let el = document.elementFromPoint(innerWidth / 2, innerHeight / 2); el; el = el.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1) return el.scrollTop;
    }
    return -1;
  });
}

test.describe("the phone drawer's swipes", () => {
  test.use({ hasTouch: true, isMobile: true });

  test.beforeEach(async ({ page }) => {
    await page.route("**/__before", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><p>The page before.</p>" }),
    );
  });

  for (const { width, height } of PHONES) {
    test(`${width}: a swipe from the left edge opens the drawer, high or low on the page`, async ({ page }) => {
      for (const share of [0.2, 0.7]) {
        // A fresh load each time: the browser keeps the last answer a page gave it about a swipe (lane strip-overscroll).
        const { cdp, edge, url } = await open(page, width, height);
        const x = Math.round(edge.x + edge.width / 2);
        const y = Math.round(edge.y + edge.height * share);
        await swipe(cdp, [x, y], [x + Math.round(width * 0.4), y + 4]);
        await expect(drawer(page)).toHaveAttribute("data-state", "open");
        expect(page.url(), "the swipe did not go back a page").toBe(url);
      }
    });

    test(`${width}: a swipe to the left inside the open drawer closes it, from a chat row or its blank middle`, async ({ page }) => {
      const { cdp, url } = await open(page, width, height);
      for (const where of ["row", "middle"] as const) {
        await page.locator("[data-sidebar-toggle]").click();
        await expect(drawer(page)).toHaveAttribute("data-state", "open");
        await sleep(400);
        // On a chat row the touch is captured to the row, and the drawer takes the capture when the swipe locks.
        const box = (where === "row"
          ? await drawer(page).getByText("Trip to Lisbon in March").boundingBox()
          : await drawer(page).boundingBox()) as Box;
        const from: Point = [
          Math.round(box.x + box.width * (where === "row" ? 0.7 : 0.6)),
          Math.round(box.y + box.height / 2),
        ];
        await swipe(cdp, from, [from[0] - Math.round(width * 0.4), from[1] + 3]);
        await expect(drawer(page)).toHaveCount(0);
        await sleep(300);
      }
      expect(page.url(), "the swipes did not go back a page").toBe(url);
    });

    test(`${width}: a vertical swipe or a short one from the edge leaves the drawer shut, and the vertical one scrolls the thread`, async ({ page }) => {
      const { cdp, edge, url } = await open(page, width, height);
      const x = Math.round(edge.x + edge.width / 2);
      const before = await threadScrollTop(page);
      expect(before).toBeGreaterThan(0);

      await swipe(cdp, [x, Math.round(edge.y + edge.height * 0.25)], [x + 3, Math.round(edge.y + edge.height * 0.7)]);
      await sleep(700);
      expect(await threadScrollTop(page)).toBeLessThan(before - 100);
      await swipe(cdp, [x, Math.round(edge.y + edge.height * 0.5)], [x + 30, Math.round(edge.y + edge.height * 0.5) + 2], 3);
      await sleep(500);
      await expect(drawer(page)).toHaveCount(0);
      expect(page.url()).toBe(url);
    });

    test(`${width}: a tap where the region crosses the sidebar icon presses the icon`, async ({ page }) => {
      const { cdp, edge } = await open(page, width, height);
      const icon = (await page.locator("[data-sidebar-toggle]").boundingBox()) as Box;
      await tap(cdp, [Math.round(Math.max(edge.x + 3, icon.x + icon.width / 2)), Math.round(icon.y + icon.height / 2)]);
      await expect(drawer(page)).toHaveAttribute("data-state", "open");
      // A vertical swipe on the drawer's chat list scrolls it and leaves it open.
      const list = (await drawer(page).boundingBox()) as Box;
      const from: Point = [Math.round(list.x + list.width * 0.5), Math.round(list.y + list.height * 0.7)];
      await swipe(cdp, from, [from[0] + 2, from[1] - 200]);
      await sleep(500);
      await expect(drawer(page)).toHaveAttribute("data-state", "open");
    });
  }
});
