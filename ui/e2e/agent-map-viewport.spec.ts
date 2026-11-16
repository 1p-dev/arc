/**
 * The chat's agent map (the helpers map, `TeamTreeModal`) in a real browser, after its viewport moved into the shared
 * `PanViewport` that the team chart now uses too (operator, 2026-11-13). The map must look and behave as it did: a
 * small team's map fits its dialog with nothing to scroll and the tree in the middle; a team larger than the window
 * caps the dialog and opens on the open chat, centred both ways; a drag on the board pans it; a press on a face is the
 * face's own click. Every test here passed before the move as well: they pin that it changed nothing.
 *
 * Gateway-agnostic: the page is the agent map gallery (ui/dev-cards/gallery-agent-map.tsx), open on load, at 1280 by
 * 720. With TEAMS_SHOTS_DIR set, each map is shot there, named by TEAMS_SHOTS_TAG. From ui/:
 *
 *   npx playwright test --project=chromium agent-map-viewport.spec.ts
 */
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { boardPoint, middle, scrollOf } from "./pan-viewport";

const GALLERY = "/dev-cards/gallery-agent-map.html";

test.use({ viewport: { width: 1280, height: 720 } });

async function shoot(target: Locator, name: string): Promise<void> {
  const dir = process.env.TEAMS_SHOTS_DIR;
  if (dir) await target.screenshot({ path: path.join(dir, `${name}-${process.env.TEAMS_SHOTS_TAG ?? "now"}.png`) });
}

async function openMap(page: Page, query = ""): Promise<{ dialog: Locator; viewport: Locator }> {
  await page.goto(`${GALLERY}${query}`);
  const dialog = page.getByTestId("team-tree-dialog");
  const viewport = page.getByTestId("team-tree-viewport");
  await expect(dialog).toBeVisible();
  // The pop has settled once the board scrolls again.
  await expect(viewport).toHaveClass(/overflow-auto/);
  return { dialog, viewport };
}

const currentFace = (page: Page) => page.locator('[data-testid="team-tree-node"][data-current="true"]');

test("a small team's map fits its dialog: nothing scrolls and the tree sits in the middle", async ({ page }) => {
  const { dialog, viewport } = await openMap(page, "?size=small");
  await shoot(dialog, "agent-map-small");
  const scroll = await scrollOf(viewport);
  expect(scroll.rangeX).toBeLessThanOrEqual(1);
  expect(scroll.rangeY).toBeLessThanOrEqual(1);
  const tree = middle(await viewport.locator(":scope > div").first().boundingBox());
  expect(Math.abs(tree.x - middle(await viewport.boundingBox()).x)).toBeLessThanOrEqual(1);
  await expect(page.getByTestId("team-tree-you-are-here")).toBeVisible();
});

test("a team larger than the window caps the dialog and opens on the open chat, centred both ways", async ({ page }) => {
  const { dialog, viewport } = await openMap(page);
  await shoot(dialog, "agent-map-wide");
  const box = await dialog.boundingBox();
  expect(box?.width).toBeLessThanOrEqual(1280 * 0.9 + 1);
  expect(box?.height).toBeLessThanOrEqual(720 - 32 + 1);
  const scroll = await scrollOf(viewport);
  expect(scroll.rangeX).toBeGreaterThan(20);
  expect(scroll.rangeY).toBeGreaterThan(20);
  const frame = middle(await viewport.boundingBox());
  const face = middle(await currentFace(page).boundingBox());
  expect(Math.abs(face.x - frame.x), "the open chat is in the middle across").toBeLessThanOrEqual(2);
  expect(Math.abs(face.y - frame.y), "and down").toBeLessThanOrEqual(2);
  await expect(page.getByTestId("team-tree-you-are-here")).toBeVisible();
});

test("a drag on the board pans the map, and a press on a face is the face's click", async ({ page }) => {
  const { dialog, viewport } = await openMap(page);
  const before = await scrollOf(viewport);
  const start = await boardPoint(viewport);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 40, start.y + 20, { steps: 4 });
  await page.mouse.move(start.x + 80, start.y + 40, { steps: 4 });
  await page.mouse.up();
  const after = await scrollOf(viewport);
  expect(Math.abs(before.left - after.left - 80), "the map followed the pointer 80px right").toBeLessThanOrEqual(1);
  expect(Math.abs(before.top - after.top - 40), "and 40px down").toBeLessThanOrEqual(1);
  await expect(dialog).toBeVisible();
  // The open chat's own face closes the map and goes nowhere.
  await currentFace(page).click();
  await expect(dialog).toBeHidden();
});
