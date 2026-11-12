/**
 * Add member's agent search, in a real browser: typing in the Agent picker's search box finds an agent by its id and
 * by its name, whatever the case. An agent is named on its contact card, so the name need not hold the id it is known
 * by, and the line under the name is its profile or its model. The search read only those two, so `general`, named
 * otherwise, could not be found by "general" in the member sheet. The keys are typed as a person types them, one by
 * one into the focused box, which a jsdom change event does not do.
 *
 * Gateway-agnostic: the page is the teams gallery (ui/dev-cards/gallery-teams.tsx), the real team page over a fake
 * gateway, where `general` is called Atlas and `counsel` General Counsel. Served by the dev server Playwright points
 * at; from ui/:
 *
 *   npx playwright test --project=chromium teams-member-search.spec.ts
 */
import { expect, test } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-teams.html";

test("Add member finds an agent by its id and by its name, in any case", async ({ page }) => {
  await page.goto(GALLERY);
  await page.locator("[data-team-members]").getByRole("button", { name: "Add member" }).click();
  const sheet = page.getByRole("dialog", { name: "Add member" });
  await sheet.getByRole("button", { name: "Agent Choose an agent" }).click();

  const search = page.locator('input[aria-label="Search agents"]');
  const picker = page.locator("[data-radix-popper-content-wrapper]").filter({ has: search });
  await expect(picker.getByText("Atlas", { exact: true })).toBeVisible();

  for (const query of ["general", "General", "GEN"]) {
    await search.click();
    await search.fill("");
    await search.pressSequentially(query);
    await expect(search, `the box holds what was typed: ${query}`).toHaveValue(query);
    // By its name, then by its id: Atlas's name and model hold no "gen".
    await expect(picker.getByText("General Counsel", { exact: true }), `${query} finds General Counsel`).toBeVisible();
    await expect(picker.getByText("Atlas", { exact: true }), `${query} finds general (Atlas)`).toBeVisible();
    await expect(picker.getByText("Scout", { exact: true }), `${query} leaves out Scout`).toHaveCount(0);
  }

  await picker.getByText("Atlas", { exact: true }).click();
  await expect(sheet.getByRole("button", { name: "Agent Atlas" })).toBeVisible();
});
