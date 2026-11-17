/**
 * The Memories page's New and its other actions, in a real browser at a desktop and a phone width (Frank, 17 Nov
 * 2026: New "does nothing, just returns to homepage"). New opens a chat with main that has already sent the request
 * to make a Memory Space and has the memory-system skill pinned, in the project the page shows, and the empty state's
 * New Memory Space does the same. Every other action (Explain more, Rescan, Trash and its way back, the audience,
 * kind and tag filters, a tag chip, a Space's card and its Fold link, a connected memory's card) stays on the
 * Memories route or goes to the route it names, and none of them goes home.
 *
 * Gateway-agnostic: the page is the project lists gallery (ui/dev-cards/gallery-project-lists.tsx) with memory
 * accounts on, where `[data-gallery-path]` is the memory router's route, `[data-gallery-kickoff]` the chat's kickoff
 * and `window.galleryAssigned` the projects chats were put in. With TEAMS_SHOTS_DIR set, the page and the chat New
 * opens are shot there, named by TEAMS_SHOTS_TAG. From ui/:
 *
 *   npx playwright test --project=chromium memories-actions.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

const LIST = "/dev-cards/gallery-project-lists.html?page=memories&accounts=on";
const GARDEN = "/dev-cards/gallery-project-lists.html?page=memories&project=project-garden";
const MEMORIES = "/manage/memories";
const CHAT = /^\/chat\/agent\/main\/aa\/[0-9a-f-]{36}$/;
const REQUEST = "I'd like to create a new Memory Space.";

const where = (page: Page) => page.locator("[data-gallery-path]");
const assigned = (page: Page) => page.evaluate(() => (window as unknown as { galleryAssigned?: unknown[] }).galleryAssigned ?? []);

async function shoot(target: Locator, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await target.screenshot({ path: path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`) });
}

/** The page open once `ready` shows, with every uncaught error it throws collected. */
async function open(page: Page, url: string, ready: (page: Page) => Locator = (p) => p.getByRole("heading", { name: "Memories", level: 1 })): Promise<string[]> {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url);
  try {
    await expect(ready(page)).toBeVisible({ timeout: 15_000 });
  } catch (error) {
    // What the page shows instead, and what it threw, so a failure says why.
    const shown = (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 800);
    throw new Error(`${url}: not ready. Page errors: ${errors.join(" | ") || "none"}. The page shows: ${shown}`, { cause: error });
  }
  // The project is known once the readout says so: New waits for it, and a press before it would be put nowhere.
  await expect(page.locator("[data-gallery-scope]")).not.toHaveText("");
  return errors;
}

for (const [width, tag] of [[1280, "desktop"], [390, "phone"]] as const) {
  test.describe(`at ${tag} width`, () => {
    test.use({ viewport: { width, height: 900 } });

    test("New opens a chat with main that is already making a Memory Space, in the project shown", async ({ page }) => {
      const errors = await open(page, LIST);
      await shoot(page.locator("#root"), `new-page-${tag}`);

      await page.getByRole("button", { name: "New", exact: true }).click();

      await expect(where(page), "New does not go home").toHaveText(CHAT);
      const kickoff = JSON.parse((await page.locator("[data-gallery-kickoff]").getAttribute("data-gallery-kickoff")) ?? "null");
      expect(kickoff).toEqual({ text: REQUEST, skills: ["memory-system"] });
      await expect(page.getByText(REQUEST, { exact: true }), "the request is the operator's first message").toBeVisible();
      const scope = await page.locator("[data-gallery-scope]").textContent();
      expect(await assigned(page), "the chat is put in the project the page shows").toEqual([
        expect.objectContaining({ projectId: scope }),
      ]);
      await shoot(page.locator("#root"), `new-chat-${tag}`);
      expect(errors).toEqual([]);
    });

    test("the empty state's New Memory Space does the same, in its own project", async ({ page }) => {
      const errors = await open(page, GARDEN, (p) => p.getByText("No memories in this project", { exact: true }));

      await page.getByRole("button", { name: "New Memory Space" }).click();

      await expect(where(page)).toHaveText(CHAT);
      expect(JSON.parse((await page.locator("[data-gallery-kickoff]").getAttribute("data-gallery-kickoff")) ?? "null")).toEqual({
        text: REQUEST,
        skills: ["memory-system"],
      });
      expect(await assigned(page)).toEqual([expect.objectContaining({ projectId: "project-garden" })]);
      expect(errors).toEqual([]);
    });

    test("Explain more, Rescan, the filters and a tag chip stay on the Memories route", async ({ page }) => {
      const errors = await open(page, LIST);
      await expect(where(page)).toHaveText(MEMORIES);
      const stays = (what: string) => expect(where(page), `${what} stays on the page`).toHaveText(MEMORIES);

      await page.getByRole("button", { name: "Explain more" }).click();
      await stays("Explain more");

      const rescan = page.getByRole("button", { name: "Rescan" });
      await rescan.click();
      await expect(rescan).toBeEnabled();
      await stays("Rescan");

      // Kind: Fold keeps its two connected memories, and no instance Space.
      await page.getByRole("tab", { name: /^Fold \d/ }).click();
      await expect(page.getByText("Launch notes", { exact: true })).toBeVisible();
      await expect(page.getByText("Recipes", { exact: true })).toHaveCount(0);
      await stays("the kind filter");
      await page.getByRole("tab", { name: /^All \d/ }).click();

      // Tag: Media keeps the Press kit.
      await page.getByRole("combobox", { name: "Tag" }).click();
      await page.getByRole("option", { name: /^media/ }).click();
      await expect(page.getByText("Press kit", { exact: true })).toBeVisible();
      await expect(page.getByText("Recipes", { exact: true })).toHaveCount(0);
      await stays("the tag menu");
      await page.getByRole("combobox", { name: "Tag" }).click();
      await page.getByRole("option", { name: /^All tags/ }).click();

      // A tag chip on a card sets the tag filter.
      await page.getByRole("button", { name: "Show only media" }).first().click();
      await expect(page.getByText("Recipes", { exact: true })).toHaveCount(0);
      await stays("a tag chip");
      await page.getByRole("combobox", { name: "Tag" }).click();
      await page.getByRole("option", { name: /^All tags/ }).click();

      await page.getByRole("tab", { name: "Public", exact: true }).click();
      await stays("the audience filter");
      expect(errors).toEqual([]);
    });

    test("Trash opens its list over the page and Memories brings the list back", async ({ page }) => {
      const errors = await open(page, LIST);

      await page.getByRole("button", { name: "Trash" }).click();
      await expect(page.getByRole("heading", { name: "Trash", level: 1 })).toBeVisible();
      await expect(where(page), "Trash stays on the Memories route").toHaveText(MEMORIES);

      await page.getByRole("button", { name: "Memories" }).click();
      await expect(page.getByRole("heading", { name: "Memories", level: 1 })).toBeVisible();
      await expect(where(page)).toHaveText(MEMORIES);
      expect(errors).toEqual([]);
    });

    test("a Space's card opens its page and its Fold link its Fold tab, and a connected memory opens its card", async ({ page }) => {
      const errors = await open(page, LIST);

      await page.getByRole("button", { name: /Brand guide/ }).first().click();
      await expect(page.getByRole("dialog")).toContainText("Brand guide");
      await expect(where(page), "a connected memory opens in a sheet, on the same route").toHaveText(MEMORIES);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);

      await page.getByRole("link", { name: /^Fold · / }).first().click();
      await expect(where(page)).toHaveText(/^\/manage\/memories\/[a-z-]+\/fold$/);

      await page.goto(LIST);
      await expect(page.getByRole("heading", { name: "Memories", level: 1 })).toBeVisible();
      await page.getByRole("button", { name: /Recipes/ }).first().click();
      await expect(where(page)).toHaveText("/manage/memories/recipes");
      expect(errors).toEqual([]);
    });
  });
}
