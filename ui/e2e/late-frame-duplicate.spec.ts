/**
 * A mid-turn message that lands just after a reply's text (T-50c00f0f7f3d; Frank on mai, 23 Nov 2026 22:00: the reply
 * "Yes. Our plans and decisions are all in the arc repos now…" showed twice for about five seconds).
 *
 * It runs the real chat page's pieces (AgentRuntimeProvider, Thread and the composer) over a stand-in for the runtime
 * that sends the events in mai's order (ui/dev-cards/gallery-late-frame-runtime.ts): the reply's durable row and the
 * message's sequenced row are pushed before the reply's last text frame, which the gateway's coalescer held. The
 * person types into the real composer while the turn runs. The page must show the reply once, the whole time.
 *
 * From ui/, with the dev server up on a free port:
 *
 *   PLAYWRIGHT_BASE_URL=http://127.0.0.1:3431 PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test --project=chromium late-frame-duplicate.spec.ts
 *
 * It runs three ways: that order with a steer; the gateway's order since #194, which flushes the held frame before the
 * pushes; that order in a chat another instance started, whose message the page sends through the session-input
 * door untagged as a steer; and a teammate's message the page never sent, drained into the turn, in either order.
 *
 * With LATE_FRAME_SHOTS set to a folder, a shot is taken while the copy would show and one after the turn ends.
 */
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { collectAppErrors } from "./no-runtime-noise";

const SHOTS = process.env.LATE_FRAME_SHOTS ? path.resolve(process.env.LATE_FRAME_SHOTS) : null;
const REPLY = "Our plans and decisions are all in the arc repos now";
const SECOND = "Platform's stop is lifted for passing messages";

const copies = (page: Page) =>
  page.evaluate((snippet) => document.body.innerText.split(snippet).length - 1, REPLY);
const CASES = [
  { name: "held", query: "" },
  { name: "flushed", query: "?order=flushed" },
  { name: "flushed-untagged", query: "?order=flushed&hosted=1" },
  { name: "flushed-teammate", query: "?order=flushed&teamchat=hide" },
  { name: "held-teammate", query: "?teamchat=hide" },
];
const shoot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.jpg`), type: "jpeg", quality: 55 });
};

for (const { name, query } of CASES) test(`a reply shows once when a mid-turn message lands just after its text, ${name} (T-50c00f0f7f3d)`, async ({ page }) => {
  // Every page error and console error, less a 500 on a route the dev server forwards to a runtime that is not there
  // (here the generated avatar, /__avatars__/generated/…): the repo's one filter for a page with no runtime behind it.
  const errors = collectAppErrors(page);
  // Which requests failed, so a console "Failed to load resource" can be named.
  const failed: string[] = [];
  page.on("response", (response) => {
    if (response.status() >= 400) failed.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });

  await page.goto(`/dev-cards/gallery-late-frame.html${query}`);
  const composer = page.getByPlaceholder("Write to Mai...");
  await expect(composer).toBeVisible();

  await page.evaluate(() => (window as unknown as { __lateFrame: { turn(): void } }).__lateFrame.turn());
  await expect.poll(() => copies(page)).toBe(1);

  if (name.endsWith("-teammate")) {
    // A teammate's message the page never sent, drained into the turn at the reply's end.
    await page.waitForTimeout(1_000);
    await page.evaluate(() =>
      (window as unknown as { __lateFrame: { inject(text: string): void } }).__lateFrame.inject(
        "Lyra: the change merged, and Ops can roll it.",
      ),
    );
  } else {
    await composer.fill("can you collect any stuff in private-repo we missed");
    await composer.press("Enter");
  }

  const seen: number[] = [];
  for (let i = 0; i < 20; i += 1) {
    seen.push(await copies(page));
    if (i === 4) await shoot(page, `${name}-during`);
    await page.waitForTimeout(100);
  }
  await expect(page.getByText(SECOND).first()).toBeVisible({ timeout: 10_000 });
  seen.push(await copies(page));
  await shoot(page, `${name}-after`);

  const log = await page.evaluate(
    () => (window as unknown as { __lateFrame: { log: unknown[] } }).__lateFrame.log,
  );
  console.log(`${name} copies seen: ${JSON.stringify(seen)}`);
  console.log(`runtime log: ${JSON.stringify(log)}`);
  console.log(`errors: ${errors.length} ${JSON.stringify([...new Set(errors)])}`);
  console.log(`failed requests: ${JSON.stringify([...new Set(failed)])}`);

  expect(Math.max(...seen)).toBe(1);
  expect(errors).toEqual([]);
});
