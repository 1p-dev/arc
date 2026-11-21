/**
 * The Agents, Memories, Jobs and Workspaces pages in a project with none of their items, in a real browser
 * (operator, 2026-11-12): each empty state's row is the page's New where it has one, then Add existing..., one size on
 * one line and no Switch to Default Project, and Add existing... opens a list of every item of the kind in every
 * project over the page, adds the one chosen to this project, which then shows it, and never moves the project
 * selector. A page whose row has a New shows that one, and no second one in its header or toolbar, at every width.
 *
 * Gateway-agnostic: the page is the project lists gallery (ui/dev-cards/gallery-project-lists.tsx) in Garden, which has
 * nothing yet, while Scout, Recipes, Quarterly report and Handbook are in the Default Project. With TEAMS_SHOTS_DIR
 * set, each empty state and each open list is shot there, named by TEAMS_SHOTS_TAG. From ui/:
 *
 *   npx playwright test --project=chromium project-empty-states.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

const GARDEN = "project-garden";

const PAGES = [
  { page: "agents", title: "No agents in this project", row: ["New agent", "Add existing…"], many: "agents", one: "agent", item: "Scout", id: "scout", locked: null },
  { page: "memories", title: "No memories in this project", row: ["New Memory Space", "Add existing…"], many: "Memory Spaces", one: "Memory Space", item: "Recipes", id: "mem-recipes", locked: "mem-scout-notes" },
  { page: "jobs", title: "No jobs in this project", row: ["Add existing…"], many: "jobs", one: "job", item: "Quarterly report", id: "job-report", locked: null, moves: true },
  { page: "workspaces", title: "No workspaces in this project", row: ["New workspace", "Add existing…"], many: "Workspaces", one: "Workspace", item: "Handbook", id: "handbook", locked: "scout-ws" },
] as const;

async function shoot(target: Locator, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await target.screenshot({ path: path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`) });
}

/** The page in Garden with its empty state on screen, and every uncaught error the page throws. */
async function openEmptyState(page: Page, name: string, title: string): Promise<{ empty: Locator; errors: string[] }> {
  const errors: string[] = [];
  const logged: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") logged.push(message.text().slice(0, 300)); });
  await page.goto(`/dev-cards/gallery-project-lists.html?page=${name}&project=${GARDEN}`);
  const heading = page.getByText(title, { exact: true });
  try {
    await expect(heading).toBeVisible({ timeout: 15_000 });
  } catch (error) {
    // What the page shows instead, and what it threw, so a failure says why.
    const shown = (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 1200);
    const html = (await page.locator("#root").innerHTML()).length;
    throw new Error(
      `${name}: no "${title}". Page errors: ${errors.join(" | ") || "none"}. Console errors: ${logged.slice(0, 5).join(" | ") || "none"}. `
        + `The page shows (${html} characters of markup): ${shown}`,
      { cause: error },
    );
  }
  return { empty: heading.locator("../.."), errors };
}

const scope = (page: Page) => page.locator("[data-gallery-scope]");

for (const kind of PAGES) {
  test.describe(kind.page, () => {
    test("the empty state's row is one size on one line, with no Switch to Default Project", async ({ page }) => {
      const { empty, errors } = await openEmptyState(page, kind.page, kind.title);
      await shoot(empty, `${kind.page}-empty-state`);
      await expect(page.getByRole("button", { name: /Switch to/ })).toHaveCount(0);
      const row = empty.getByRole("button", { name: "Add existing…" }).locator("..");
      const buttons = row.getByRole("button");
      await expect(buttons).toHaveText([...kind.row]);
      const boxes = (await Promise.all((await buttons.all()).map((button) => button.boundingBox()))).map((box) => box!);
      for (const box of boxes) {
        expect(box.height, "one height").toBe(boxes[0].height);
        expect(box.y, "one line").toBe(boxes[0].y);
      }
      expect(errors).toEqual([]);
    });

    // A page whose empty state makes something has that New there, and no second one in its header or toolbar.
    if (kind.row[0].startsWith("New")) {
      test("shows one New button on the page, the empty state's, at a desktop and a phone width", async ({ page }) => {
        for (const [width, tag] of [[1280, "desktop"], [390, "phone"]] as const) {
          await page.setViewportSize({ width, height: 900 });
          const { empty, errors } = await openEmptyState(page, kind.page, kind.title);
          await shoot(page.locator("#root"), `${kind.page}-page-${tag}`);
          await expect(page.getByRole("button", { name: /^New\b/ }), `${width}px: one New button on the page`).toHaveCount(1);
          await expect(empty.getByRole("button", { name: /^New\b/ }), `${width}px: it is the empty state's`).toHaveCount(1);
          expect(errors).toEqual([]);
        }
      });
    }

    test("Add existing lists an item from another project, adds it here, and leaves the project as it was", async ({ page }) => {
      const { empty, errors } = await openEmptyState(page, kind.page, kind.title);
      await expect(scope(page)).toHaveText(GARDEN);

      await empty.getByRole("button", { name: "Add existing…" }).click();
      const sheet = page.getByRole("dialog", { name: `Add existing ${kind.many}` });
      const row = sheet.locator(`[data-add-existing-row="${kind.id}"]`);
      await expect(row).toContainText(kind.item);
      await expect(row).toContainText("Default Project");
      if (kind.locked) await expect(sheet.locator(`[data-add-existing-row="${kind.locked}"]`)).toContainText("Follows its agent");
      await shoot(sheet, `${kind.page}-add-existing`);
      await sheet.getByRole("button", { name: "Cancel" }).click();
      await expect(sheet).toBeHidden();
      await expect(scope(page), "closing the list leaves the project as it was").toHaveText(GARDEN);

      await empty.getByRole("button", { name: "Add existing…" }).click();
      await sheet.getByRole("searchbox", { name: `Search ${kind.many}` }).fill(kind.item.toUpperCase());
      await sheet.getByRole("checkbox", { name: kind.item }).click();
      await sheet.getByRole("button", { name: `Add ${kind.one}` }).click();
      if ("moves" in kind) {
        // A job is in one project: the move is asked first, naming the job and the project it leaves.
        const question = page.getByRole("alertdialog", { name: "Move this job to Garden?" });
        await expect(question).toContainText(`${kind.item} leaves Default Project.`);
        await question.getByRole("button", { name: "Move job" }).click();
      }
      await expect(sheet).toBeHidden();
      await expect(page.getByText(kind.title, { exact: true }), "the empty state gives way to the list").toHaveCount(0);
      await expect(page.getByText(kind.item, { exact: true }).first(), "the added item is on the page").toBeVisible();
      await expect(scope(page), "adding leaves the project as it was").toHaveText(GARDEN);
      expect(errors).toEqual([]);
    });
  });
}
