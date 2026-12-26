/**
 * Shots of the to-do lists in the thread layout gallery (gallery-thread-todos.ts). Run vite from `ui/` on a free port
 * first (`VITE_NO_HTTPS=1 npx vite --port 3441 --strictPort`), then, from `ui/`:
 *
 *   node dev-cards/gallery-thread-todos.shoot.mjs http://127.0.0.1:3441 <out dir>
 *
 * It writes `<scene>-<width>-<theme>.png` at 1280 and 390 wide, light and dark, and measures what the thread drew: each
 * list's title, the space between two lists, the steps' words, and whether the hidden list's name is in the reply before
 * the steps are opened. `SCENES=todo-own,...` takes only some. It exits 1 when a number is not the one the scene should have.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3441";
const out = path.resolve(process.argv[3] ?? "thread-todo-shots");
mkdirSync(out, { recursive: true });

const VIEWS = { 1280: { width: 1280, height: 800 }, 390: { width: 390, height: 844 } };
const HIDDEN = "Stall checks";
const TITLES = {
  "todo-unnamed": ["To-do"],
  "todo-named": ["Winter market stall"],
  "todo-two": ["Winter market stall", "Saturday deliveries"],
  "todo-own": ["Winter market stall"],
};
const AVATAR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="#d9d4cc"/></svg>';

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
let failed = false;

/**
 * The lists the reply drew, where they stand, whether the page scrolls sideways, and the words on show. A reply's closed
 * steps stay in the page at no height, hidden from the person and from a screen reader, so their words are left out.
 */
function measure() {
  const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let shownText = "";
  while (words.nextNode()) {
    if (!words.currentNode.parentElement?.closest('[aria-hidden="true"], script, style')) shownText += `${words.currentNode.data} `;
  }
  const closed = [...document.querySelectorAll('[role="region"][aria-hidden="true"]')];
  const lists = [...document.querySelectorAll(".todo-list")];
  const boxes = lists.map((list) => list.getBoundingClientRect());
  return {
    titles: lists.map((list) => list.querySelector(".todo-title")?.textContent),
    gaps: boxes.slice(1).map((box, index) => Math.round(box.top - boxes[index].bottom)),
    text: shownText,
    closedStepsHeight: Math.max(0, ...closed.map((steps) => steps.parentElement.parentElement.parentElement.getBoundingClientRect().height)),
    sideways: document.documentElement.scrollWidth - window.innerWidth,
  };
}

/** Opens the reply's steps, then the hidden list's own step, and reads its rows. */
async function openOwnList(page) {
  await page.getByRole("button", { name: /\d+ steps/ }).first().click();
  await page.getByRole("button", { name: new RegExp(HIDDEN) }).click();
  const list = page.getByRole("list", { name: "Its own to-do list" });
  await list.waitFor();
  await page.waitForTimeout(600);
  await list.scrollIntoViewIfNeeded();
  return await list.getByRole("listitem").count();
}

async function shoot(scene, width, theme) {
  const context = await browser.newContext({ viewport: VIEWS[width], colorScheme: theme });
  await context.route("**/__avatars__/**", (route) => route.fulfill({ status: 200, contentType: "image/svg+xml", body: AVATAR }));
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
  await page.goto(`${base}/dev-cards/gallery-thread-layout.html?thread=${scene}&theme=${theme}`, { waitUntil: "load", timeout: 120_000 });
  await page.waitForSelector(".todo-list", { timeout: 120_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(900);
  const { text, ...drawn } = await page.evaluate(measure);
  const hiddenInReply = text.includes(HIDDEN);
  const ownRows = scene === "todo-own" ? await openOwnList(page) : null;
  await page.screenshot({ path: path.join(out, `${scene}-${width}-${theme}.png`) });
  await context.close();
  const ok =
    JSON.stringify(drawn.titles) === JSON.stringify(TITLES[scene]) &&
    drawn.gaps.every((gap) => gap === 20) &&
    drawn.sideways <= 0 &&
    drawn.closedStepsHeight === 0 &&
    !hiddenInReply &&
    (ownRows === null || ownRows === 4) &&
    errors.length === 0;
  if (!ok) failed = true;
  console.log(JSON.stringify({ scene, width, theme, ok, ...drawn, hiddenInReply, ownRows, errors }));
}

const scenes = process.env.SCENES?.split(",") ?? Object.keys(TITLES);
for (const scene of scenes) {
  for (const width of [1280, 390]) {
    for (const theme of ["light", "dark"]) await shoot(scene, width, theme);
  }
}
await browser.close();
process.exitCode = failed ? 1 : 0;
