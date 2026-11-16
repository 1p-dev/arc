/**
 * Duplicate team, in a real browser (private-repo 1p/plans/arc/decisions/2026-nov/general.md, "A division or a
 * team clones in one step"; operator, 2026-11-13: "we should be able to clone a team easily", "so we can make
 * adjustments without changing teams for other divisions"). The copy has the same agents as members, in the same
 * roles, titles and chart, and keeps no link to the original, so a change to the copy leaves the original as it was.
 *
 * Gateway-agnostic: the page is the teams gallery (ui/dev-cards/gallery-teams.tsx), the real Teams pages over a fake
 * gateway whose `teams.duplicate` copies a team with copies of its members and refuses a name a team in its projects
 * has. With TEAMS_SHOTS_DIR set, the Team actions menu, the row's menu and the Duplicate team sheet are shot there,
 * named by TEAMS_SHOTS_TAG. From ui/:
 *
 *   npx playwright test --project=chromium teams-duplicate.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-teams.html";

function shotPath(name: string): string | null {
  const dir = process.env.TEAMS_SHOTS_DIR;
  return dir ? path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`) : null;
}

/** The top of the page, where the header and an open menu are. */
async function shootTop(page: Page, name: string, height = 420): Promise<void> {
  const file = shotPath(name);
  if (file) await page.screenshot({ path: file, clip: { x: 0, y: 0, width: page.viewportSize()?.width ?? 1280, height } });
}

async function shoot(target: Locator, name: string): Promise<void> {
  const file = shotPath(name);
  if (file) await target.screenshot({ path: file });
}

/** Duplicate team… in the open menu, and the sheet once it has slid in, with the name it suggests. */
async function openDuplicate(page: Page, menuShot: string): Promise<Locator> {
  const item = page.getByRole("menu").getByRole("menuitem", { name: "Duplicate team…" });
  await expect(item).toBeVisible();
  await shootTop(page, menuShot);
  await item.click();
  const sheet = page.getByRole("dialog", { name: "Duplicate team" });
  await expect(sheet).toHaveAttribute("data-state", "open");
  await expect(sheet.getByLabel("Name")).toBeVisible();
  await page.waitForTimeout(400);
  return sheet;
}

/** A team's row on the Teams list, by its id in the gallery. */
const row = (page: Page, id: string) => page.locator(`[data-team="${id}"]`);

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
});

test("duplicates Research from Team actions, and renaming a member's title in the copy leaves Research as it was", async ({ page }) => {
  await page.goto(GALLERY);
  await expect(page.getByRole("heading", { level: 1, name: "Research" })).toBeVisible();
  await expect(page.locator('[data-team-member-row="lead"]')).toContainText("Lead");

  await page.getByRole("button", { name: "Team actions" }).click();
  const sheet = await openDuplicate(page, "team-actions-menu");
  await expect(sheet.getByLabel("Name")).toHaveValue("Research copy");
  await shoot(sheet, "duplicate-team-sheet");
  await sheet.getByRole("button", { name: "Duplicate" }).click();

  // On the copy's page, with the same member in the same role.
  await expect(page.getByRole("heading", { level: 1, name: "Research copy" })).toBeVisible();
  await expect(sheet).toHaveCount(0);
  const lead = page.locator('[data-team-member-row="lead"]');
  await expect(lead).toContainText("Manager");
  await lead.locator("[data-member-open]").click();
  const member = page.getByRole("dialog", { name: "Edit member" });
  await expect(member).toHaveAttribute("data-state", "open");
  await member.getByLabel("Title").fill("Paris lead");
  await member.getByRole("button", { name: "Save" }).click();
  await expect(member).toHaveCount(0);
  await expect(lead).toContainText("Paris lead");

  // Back to the list: both teams are there, and Research is as it was.
  await page.getByRole("button", { name: "Back to Teams" }).click();
  await expect(row(page, "research")).toBeVisible();
  await expect(page.getByRole("link", { name: /^Research copy/ })).toBeVisible();
  await row(page, "research").getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1, name: "Research" })).toBeVisible();
  const original = page.locator('[data-team-member-row="lead"]');
  await expect(original).toContainText("Manager");
  await expect(original).toContainText("Lead");
  await expect(original).not.toContainText("Paris lead");
});

test("duplicates a team from its row on the Teams list, and the next copy is suggested as copy 2", async ({ page }) => {
  await page.goto(`${GALLERY}?page=teams`);
  await expect(row(page, "research")).toBeVisible();

  await row(page, "research").getByRole("button", { name: "Research actions" }).click();
  const first = await openDuplicate(page, "teams-row-menu");
  await expect(first.getByLabel("Name")).toHaveValue("Research copy");
  await first.getByRole("button", { name: "Duplicate" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Research copy" })).toBeVisible();

  await page.getByRole("button", { name: "Back to Teams" }).click();
  await row(page, "research").getByRole("button", { name: "Research actions" }).click();
  const second = await openDuplicate(page, "teams-row-menu-again");
  await expect(second.getByLabel("Name")).toHaveValue("Research copy 2");

  // A name a team in its projects has is refused under the field, and nothing is made.
  await second.getByLabel("Name").fill("Writers");
  await second.getByRole("button", { name: "Duplicate" }).click();
  await expect(second.getByText("Default Project already has a team named Writers. Give the copy another name.")).toBeVisible();
  await expect(second.getByLabel("Name")).toHaveAttribute("aria-invalid", "true");
  await shoot(second, "duplicate-team-sheet-refused");
});
