/**
 * A team's description and its projects, in a real browser (operator, 2026-11-13). The description is what agents
 * read when they choose who does the work, so it is markdown and stays off the page: the header shows the name, the
 * summary and one muted line, "Member of 1 project. Change", and the description is written in the Edit team sheet
 * as notes for agents, with a preview. In the member sheet, Reports to offers only the team's managers, and reads
 * "Add a manager", greyed out, in a team with none.
 *
 * Gateway-agnostic: the page is the teams gallery (ui/dev-cards/gallery-teams.tsx), the real team page over a fake
 * gateway: Research, led by Lead (a manager), with a description in markdown, and Writers, with no members
 * (`?team=writers`). With TEAMS_SHOTS_DIR set, the header, the Edit team sheet and the member sheet's Reports to are
 * shot there, named by TEAMS_SHOTS_TAG, each before its first check, so the code before this change is shot too.
 * From ui/:
 *
 *   npx playwright test --project=chromium teams-description.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-teams.html";

function shotPath(name: string): string | null {
  const dir = process.env.TEAMS_SHOTS_DIR;
  return dir ? path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`) : null;
}

async function shoot(target: Locator, name: string): Promise<void> {
  const file = shotPath(name);
  if (file) await target.screenshot({ path: file });
}

/** The top of the page, where the header is. */
async function shootTop(page: Page, name: string, height = 420): Promise<void> {
  const file = shotPath(name);
  if (file) await page.screenshot({ path: file, clip: { x: 0, y: 0, width: page.viewportSize()?.width ?? 1280, height } });
}

/** A sheet once it has slid in. */
async function openSheet(page: Page, opener: Locator, name: string): Promise<Locator> {
  await opener.click();
  const sheet = page.getByRole("dialog", { name });
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute("data-state", "open");
  await page.waitForTimeout(400);
  return sheet;
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
});

test("a team's header shows its summary and one line of its projects, and not its description", async ({ page }) => {
  await page.goto(GALLERY);
  await expect(page.getByRole("heading", { level: 1, name: "Research" })).toBeVisible();
  await expect(page.locator('[data-team-member-row="lead"]')).toBeVisible();
  await shootTop(page, "team-header");

  await expect(page.getByText(/Fact checks/)).toHaveCount(0);
  const line = page.locator("[data-team-projects]");
  await expect(line).toHaveText(/^Member of 1 project\. Change/);
  await expect(line).toHaveAttribute("title", "Default Project");
  // In the header, directly under the summary: one summary line below the title.
  const title = (await page.getByRole("heading", { level: 1, name: "Research" }).boundingBox())!;
  const under = (await line.boundingBox())!;
  const gap = under.y - (title.y + title.height);
  expect(gap, "the line sits below the title, with the summary between them").toBeGreaterThan(16);
  expect(gap, "and no more than the summary between them").toBeLessThan(40);
  await line.getByRole("button", { name: "Change the team's projects" }).click();
  await expect(page.getByRole("heading", { name: "Projects this team works in" })).toBeVisible();
});

test("Edit team writes the description as notes for agents in markdown, with a preview", async ({ page }) => {
  await page.goto(GALLERY);
  const sheet = await openSheet(page, page.getByRole("button", { name: "Edit team" }), "Edit team");
  await shoot(sheet, "edit-team-sheet");

  const notes = sheet.getByLabel("Notes for agents (markdown)");
  await expect(notes).toHaveValue(/^## The work it takes on/);
  await expect(sheet.getByText("The team's remit, read by agents choosing who does the work.")).toBeVisible();
  await sheet.getByRole("radio", { name: "Preview" }).click();
  const preview = sheet.locator("[data-agent-notes-preview]");
  await expect(preview).toContainText("Fact checks before anything is published");
  await expect(preview).not.toContainText("##");
  await shoot(sheet, "edit-team-sheet-preview");
});

test("Reports to offers the team's managers, and reads Add a manager, greyed out, in a team with none", async ({ page }) => {
  await page.goto(GALLERY);
  const sheet = await openSheet(page, page.locator("[data-team-members]").getByRole("button", { name: "Add member" }), "Add member");
  await sheet.getByRole("button", { name: "Agent Choose an agent" }).click();
  const search = page.locator('input[aria-label="Search agents"]');
  const picker = page.locator("[data-radix-popper-content-wrapper]").filter({ has: search });
  await picker.getByText("Atlas", { exact: true }).click();
  await expect(search).toHaveCount(0);
  await sheet.getByRole("button", { name: "Reports to No one" }).click();
  await expect(picker.getByText("Lead", { exact: true })).toBeVisible();
  await shootTop(page, "member-reports-to-managers", 800);

  await page.goto(`${GALLERY}?team=writers`);
  await expect(page.getByRole("heading", { level: 1, name: "Writers" })).toBeVisible();
  const writers = await openSheet(page, page.locator("[data-team-members]").getByRole("button", { name: "Add member" }), "Add member");
  await shoot(writers, "member-reports-to-none");
  const reports = writers.getByRole("button", { name: "Reports to Add a manager" });
  await expect(reports).toBeVisible();
  await expect(reports).toBeDisabled();
});
