/**
 * A radio is a circle, chosen or not, in a real browser (a live check of roll 33: the Add Fold Source form's unchosen
 * Fold Space radio was a rounded square beside the chosen, round Fold server one). The global `corner-shape: squircle`
 * turns the full radius of a 16px control into a rounded square, so the radio opts out with `corner-shape: round`.
 * The browser's own words for the two shapes come from two reference boxes beside the form's Kind choice, so the check
 * does not depend on how a browser writes them.
 *
 * Gateway-agnostic: the page is the radio gallery (ui/dev-cards/gallery-radio.tsx). With TEAMS_SHOTS_DIR set, the Kind
 * choice is shot there, at three times the pixels, named by TEAMS_SHOTS_TAG. From ui/:
 *
 *   npx playwright test --project=chromium radio-round.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-radio.html";

test.use({ deviceScaleFactor: 3 });

async function shoot(target: Locator, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await target.screenshot({ path: path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`) });
}

const cornerShape = (target: Locator) => target.evaluate((element) => getComputedStyle(element).getPropertyValue("corner-shape"));

test("both Kind radios have the corner shape of a circle", async ({ page }) => {
  await page.goto(GALLERY);
  const kind = page.locator("[data-gallery-kind]");
  const radios = kind.getByRole("radio");
  await expect(radios).toHaveCount(2);
  await expect(radios.nth(0)).toBeChecked();
  await expect(radios.nth(1)).not.toBeChecked();
  await shoot(kind, "radio-kind");

  const circle = await cornerShape(page.locator('[data-reference="circle"]'));
  const squircle = await cornerShape(page.locator('[data-reference="squircle"]'));
  expect(circle, "the browser tells a circle from the global squircle").not.toBe(squircle);
  expect(await cornerShape(radios.nth(0)), "the chosen radio").toBe(circle);
  expect(await cornerShape(radios.nth(1)), "the radio not chosen").toBe(circle);
});
