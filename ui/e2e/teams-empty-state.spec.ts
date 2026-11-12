/**
 * The Teams page in a project with no teams, in a real browser (operator, 2026-11-12): its empty state offers exactly
 * New team and Add existing..., one size on one line ("do you check for uneven buttons?"; Switch to Default Project
 * is gone from it), and Add existing... opens a list of every team in every project over the page, adds the one
 * chosen to this project, and never moves the project selector ("it shouldnt change the project to all projects").
 *
 * Gateway-agnostic: the page is the teams gallery (ui/dev-cards/gallery-teams.tsx) at `?page=teams&project=
 * project-garden`, the real Teams page in Garden, which has no teams, while Research and Writers are in the Default
 * Project. With TEAMS_SHOTS_DIR set, the empty state and the open picker are shot there, named by TEAMS_SHOTS_TAG.
 * From ui/:
 *
 *   npx playwright test --project=chromium teams-empty-state.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-teams.html?page=teams&project=project-garden";
const GARDEN = "project-garden";

async function shoot(target: Locator, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await target.screenshot({ path: path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`) });
}

async function openEmptyState(page: Page): Promise<Locator> {
  await page.goto(GALLERY);
  const empty = page.locator('[data-assist-surface="Teams"]');
  await expect(empty.getByText("No teams in this project")).toBeVisible();
  return empty;
}

const scope = (page: Page) => page.locator("[data-gallery-scope]");

test("the empty state offers New team and Add existing..., one size on one line", async ({ page }) => {
  const empty = await openEmptyState(page);
  await shoot(empty, "teams-empty-state");
  const row = empty.getByRole("button", { name: "Add existing…" }).locator("..");
  const buttons = row.getByRole("button");
  await expect(buttons).toHaveText(["New team", "Add existing…"]);
  const boxes = await Promise.all((await buttons.all()).map((button) => button.boundingBox()));
  const [first, second] = boxes.map((box) => box!);
  expect(second.height, "the two buttons are one height").toBe(first.height);
  expect(second.y, "the two buttons stand on one line").toBe(first.y);
});

test("Add existing... lists every team with its projects and adds one to this project, which stays selected", async ({ page }) => {
  const empty = await openEmptyState(page);
  await expect(scope(page)).toHaveText(GARDEN);

  await empty.getByRole("button", { name: "Add existing…" }).click();
  const sheet = page.getByRole("dialog", { name: "Add existing teams" });
  const research = sheet.locator('[data-add-existing-row="research"]');
  await expect(research).toContainText("Research");
  await expect(research).toContainText("Default Project");
  await expect(sheet.locator('[data-add-existing-row="writers"]')).toContainText("Writers");
  await shoot(sheet, "teams-add-existing");
  await sheet.getByRole("button", { name: "Cancel" }).click();
  await expect(sheet).toBeHidden();
  await expect(scope(page), "closing the picker leaves the project as it was").toHaveText(GARDEN);

  await empty.getByRole("button", { name: "Add existing…" }).click();
  await sheet.getByRole("searchbox", { name: "Search teams" }).fill("RESEARCH");
  await expect(sheet.locator('[data-add-existing-row="writers"]')).toHaveCount(0);
  await sheet.getByRole("checkbox", { name: "Research" }).click();
  await sheet.getByRole("button", { name: "Add team" }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByRole("link", { name: /^Research/ }), "the added team is on the page").toBeVisible();
  await expect(scope(page), "adding a team leaves the project as it was").toHaveText(GARDEN);
});
