/**
 * The two-list component in a real browser (routable model lists plan, phase 2b).
 *
 * - Providers: the accounts sit in Routable and Not routable, a move between them shows, and each row says what it
 *   serves and is kept from.
 * - Agent Models' default chain at 390 px: a row's name is not crushed against its badges and its effort select. The
 *   controls drop to a line of their own, right aligned, once the body and they do not fit side by side.
 *
 * Gateway-agnostic: the page is the routable lists gallery (ui/dev-cards/gallery-routable-lists.tsx). With
 * TEAMS_SHOTS_DIR set, each state is shot there, named by the viewport. From ui/:
 *
 *   npx playwright test --project=chromium routable-lists.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-routable-lists.html";
const VIEWPORTS = [
  { name: "desktop", width: 1100, height: 900 },
  { name: "phone", width: 390, height: 844 },
] as const;

async function shoot(page: Page, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

async function box(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const found = await locator.boundingBox();
  expect(found, "on screen").not.toBeNull();
  return found!;
}

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

for (const viewport of VIEWPORTS) {
  test.describe(`${viewport.name} (${viewport.width} px)`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test("Providers: two lists, what each row serves and is kept from, and a key moved up", async ({ page }) => {
      const errors = collectErrors(page);
      await page.goto(`${GALLERY}?page=providers`);
      const routable = page.getByRole("list", { name: "Routable", exact: true });
      const kept = page.getByRole("list", { name: "Not routable", exact: true });
      await expect(routable).toBeVisible({ timeout: 15_000 });
      await expect(kept).toBeVisible();
      expect((await box(routable)).y, "Routable is above Not routable").toBeLessThan((await box(kept)).y);
      await expect(routable.getByTitle("View provider details")).toHaveCount(3);
      await expect(kept.getByTitle("View provider details")).toHaveCount(1);
      await expect(kept.getByText("Kept from chat.")).toBeVisible();
      await expect(routable.getByText("Serves chat, embeddings and web search.")).toBeVisible();
      // No name is cut short by the kind and plan chips beside it: they wrap under the name instead.
      for (const name of await page.getByTitle("View provider details").locator("span.truncate").all()) {
        const cut = await name.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
        expect(cut, `"${await name.textContent()}" shows whole`).toBe(false);
      }
      await shoot(page, `providers-${viewport.name}-before`);

      await page.getByRole("button", { name: /^Make routable: Claude Work key/ }).click();
      await expect(routable.getByTitle("View provider details")).toHaveCount(4);
      await expect(page.getByText("Nothing here. Drag an account down")).toBeVisible();
      await shoot(page, `providers-${viewport.name}-key-moved-up`);
      expect(errors).toEqual([]);
    });

    test("Agent Models: no row's name is cut short, and the controls never cover the body", async ({ page }) => {
      const errors = collectErrors(page);
      await page.goto(`${GALLERY}?page=chain`);
      const rows = page.getByRole("listitem");
      await expect(rows.first()).toBeVisible({ timeout: 15_000 });
      await expect(rows).toHaveCount(5);
      for (let i = 0; i < 5; i += 1) {
        const row = rows.nth(i);
        const info = row.getByRole("button", { name: /model information$/ });
        const body = await box(info);
        const nameText = info.locator("span.truncate").first();
        const cut = await nameText.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
        expect(cut, `row ${i + 1}: the whole name shows, nothing of it is cut`).toBe(false);
        const controls = await box(row.getByTitle("Move up (higher priority)").locator("xpath=ancestor::div[contains(@class,'ml-auto')][1]"));
        const apart = controls.x >= body.x + body.width - 1 || controls.y >= body.y + body.height - 1;
        expect(apart, `row ${i + 1}: the controls are beside the body or under it, never over it`).toBe(true);
        // Everything of the row stays inside the row.
        const rowBox = await box(row);
        expect(controls.x + controls.width, `row ${i + 1}: the controls stay inside the row`).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);
      }
      await shoot(page, `chain-${viewport.name}`);
      expect(errors).toEqual([]);
    });
  });
}
