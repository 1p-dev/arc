/**
 * Opening a chat lands at its newest message, the bottom of the transcript, every time (private-repo/1p/plans/ui-shell/ B52): from
 * the sidebar and on a cold load of its URL, on the desktop and on a phone. Once the transcript is revealed and has
 * had a second and a half to settle, the viewport's end must be on screen.
 *
 * What failed (measured 2026-10-12, mai before the shell rework and the dev build alike): a card in the latest turn
 * drew from its placeholder after the reveal and the reply-start hold kept the view where that reply starts, 350 to
 * 1,250 px above the end, in two of seven cold loads at 1440 by 900 and half of them on a phone. The fix is the
 * landing in ui/src/components/assistant-ui/thread/thread-landing.ts; its unit and Thread tests sit beside it.
 *
 * Live: the shell mounts only once the runtime is connected, so this signs in (PLAYER_ONE_USER and PLAYER_ONE_PASS, skipped
 * without them) against the https dev server, which reaches the instance:
 *
 *   PLAYWRIGHT_BASE_URL=https://localhost:3248 PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test chat-landing.spec.ts
 *
 * The chats are the first rows of the sidebar, opened by a click, then each by a cold load of its URL. Point it at
 * chats that carry cards in their latest turn, which is where the fault showed, with PLAYER_ONE_LANDING_CHATS: chat paths
 * separated by commas (on mai, the live-test project's card chats). Reading chats only: nothing is sent.
 */
import { devices, expect, test, type Browser, type Page } from "@playwright/test";
import { SHELL_SIGN_IN_AVAILABLE, SHELL_SIGN_IN_SKIP_REASON, signInToShell } from "./shell-sign-in";

/** How long a revealed transcript is given to settle before it is measured (late cards, images, fonts). */
const SETTLE_MS = 1_500;
/** Sidebar rows opened by a click when no chats are named. */
const SIDEBAR_ROWS = 6;
/** Rounding: the end is on screen when less than this is left below it. */
const AT_END_PX = 2;

const NAMED = (process.env.PLAYER_ONE_LANDING_CHATS ?? "")
  .split(",")
  .map((path) => path.trim())
  .filter((path) => path.startsWith("/chat/"));

type Landing = { path: string; scrollTop: number; scrollHeight: number; clientHeight: number; gap: number };

/** Marks the transcript on screen now, so the next measurement waits for the one the open mounts. */
async function markOpenTranscript(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.querySelector("[data-chat-transcript-region] [data-thread-spacer]")?.parentElement?.setAttribute("data-landing-before", "");
  });
}

/** Waits for the opened chat's transcript to be revealed, gives it time to settle, and reads where it rests. */
async function landing(page: Page): Promise<Landing> {
  await page.waitForFunction(
    () => {
      if (!location.pathname.startsWith("/chat/")) return false;
      const viewport = document.querySelector("[data-chat-transcript-region] [data-thread-spacer]")?.parentElement;
      if (!viewport || viewport.hasAttribute("data-landing-before")) return false;
      if (getComputedStyle(viewport).visibility === "hidden") return false;
      return viewport.querySelector(".chat-thread-reveal [data-message-id]") !== null;
    },
    undefined,
    { timeout: 30_000 },
  );
  await page.waitForTimeout(SETTLE_MS);
  return page.evaluate(() => {
    const viewport = document.querySelector("[data-chat-transcript-region] [data-thread-spacer]")?.parentElement as HTMLElement;
    const { scrollTop, scrollHeight, clientHeight } = viewport;
    return { path: location.pathname, scrollTop: Math.round(scrollTop), scrollHeight, clientHeight, gap: Math.round(scrollHeight - scrollTop - clientHeight) };
  });
}

async function coldLoads(page: Page, paths: string[]): Promise<Landing[]> {
  const out: Landing[] = [];
  for (const path of paths) {
    await page.goto(path, { waitUntil: "domcontentloaded" });
    out.push(await landing(page));
  }
  return out;
}

const atEnd = (landings: Landing[]) => landings.filter((l) => l.gap > AT_END_PX);

test.describe("opening a chat lands at its newest message", () => {
  test.skip(!SHELL_SIGN_IN_AVAILABLE, SHELL_SIGN_IN_SKIP_REASON);
  test.setTimeout(240_000);

  test("on the desktop, from the sidebar and on a cold load", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signInToShell(page);
    if (NAMED[0]) await page.goto(NAMED[0], { waitUntil: "domcontentloaded" });
    const rows = page.locator("[data-sidebar-chat-row]");
    await rows.first().waitFor({ timeout: 30_000 });

    const clicked: Landing[] = [];
    const count = Math.min(SIDEBAR_ROWS, await rows.count());
    for (let i = 0; i < count; i += 1) {
      await markOpenTranscript(page);
      const row = rows.nth(i);
      await row.scrollIntoViewIfNeeded();
      await row.click();
      clicked.push(await landing(page));
    }
    expect(atEnd(clicked), JSON.stringify(clicked)).toEqual([]);

    const cold = await coldLoads(page, NAMED.length ? NAMED : clicked.map((l) => l.path));
    expect(atEnd(cold), JSON.stringify(cold)).toEqual([]);
  });

  test("on a phone, on a cold load", async ({ browser, baseURL }: { browser: Browser; baseURL?: string }) => {
    const context = await browser.newContext({ ...devices["Pixel 7"], viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true, baseURL });
    const page = await context.newPage();
    try {
      await signInToShell(page);
      let paths = NAMED;
      if (!paths.length) {
        // The phone's sidebar is a drawer: read the chats from the desktop's list in a page of its own.
        const desk = await browser.newPage({ viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true, baseURL });
        await signInToShell(desk);
        const rows = desk.locator("[data-sidebar-chat-row]");
        await rows.first().waitFor({ timeout: 30_000 });
        paths = [];
        for (let i = 0; i < Math.min(SIDEBAR_ROWS, await rows.count()); i += 1) {
          await markOpenTranscript(desk);
          await rows.nth(i).click();
          paths.push((await landing(desk)).path);
        }
        await desk.close();
      }
      const cold = await coldLoads(page, paths);
      expect(atEnd(cold), JSON.stringify(cold)).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
