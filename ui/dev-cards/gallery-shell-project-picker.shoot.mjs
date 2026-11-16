/**
 * Shoots the sidebar's project picker open over a long list, scrolled part way, so its footer (New project, pinned
 * under the list with the raised shadow along its top) can be looked at: the desktop column's inline picker
 * (gallery-shell.html) at 1280 and the phone drawer's popover (gallery-shell-phone.html?drawer=1) at 390 on a touch
 * device, light and dark, each whole and as a close crop of the picker at twice the pixels. It also checks what a
 * shot cannot: the footer sits outside the list's scroll and stays in sight, its label is bold in the full text
 * colour, its top edge has the shadow and a hairline, it is at least 44 px tall on the phone, and Escape still
 * closes the picker. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-shell-project-picker.shoot.mjs http://127.0.0.1:3436 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. Exits 1 when a check fails.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3436";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const PROJECTS = 40;
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

/** Opens the picker and scrolls its list a third of the way, as a person part way down it. */
async function openPicker(tab, phone) {
  if (phone) {
    await tab.locator('button[aria-label="Menu"]').first().tap();
    await tab.waitForTimeout(500);
  }
  await tab.locator('[data-testid="project-selector-trigger"]').first().click();
  const picker = phone ? tab.locator("[data-header-popover][role='dialog']") : tab.getByTestId("project-picker-inline");
  await picker.waitFor({ timeout: 15_000 });
  await tab.waitForTimeout(400);
  await picker.evaluate((root) => {
    const list = root.querySelector("[cmdk-list]");
    list.scrollTop = Math.round((list.scrollHeight - list.clientHeight) / 3);
    list.dispatchEvent(new Event("scroll"));
  });
  await tab.waitForTimeout(300);
  return picker;
}

/** The footer's rules, read from the drawn page. */
async function check(tab, picker, tag, phone) {
  const result = await picker.evaluate((root) => {
    const footer = root.querySelector('[data-testid="project-picker-footer"]');
    const button = footer?.querySelector("button");
    const list = root.querySelector("[cmdk-list]");
    if (!footer || !button || !list) return { missing: true };
    const box = button.getBoundingClientRect();
    const panel = root.getBoundingClientRect();
    const style = getComputedStyle(button);
    const icon = button.querySelector("svg");
    return {
      inList: list.contains(button),
      scrolled: list.scrollTop,
      listScrolls: list.scrollHeight > list.clientHeight,
      height: Math.round(box.height * 10) / 10,
      inSight: box.top >= panel.top && box.bottom <= panel.bottom && box.bottom <= window.innerHeight,
      weight: style.fontWeight,
      color: style.color,
      iconColor: icon ? getComputedStyle(icon).color : null,
      shadow: getComputedStyle(footer).boxShadow,
      border: getComputedStyle(footer).borderTopWidth,
    };
  });
  console.log(JSON.stringify({ tag, ...result }));
  if (result.missing) return failures.push(`${tag}: no footer`);
  if (result.inList) failures.push(`${tag}: New project scrolls with the list`);
  if (!result.listScrolls || result.scrolled === 0) failures.push(`${tag}: the list did not scroll`);
  if (!result.inSight) failures.push(`${tag}: New project is out of sight`);
  if (Number(result.weight) < 600) failures.push(`${tag}: label weight ${result.weight}`);
  if (result.iconColor !== result.color) failures.push(`${tag}: the + is ${result.iconColor}, the label ${result.color}`);
  if (!result.shadow || result.shadow === "none") failures.push(`${tag}: no shadow on the footer`);
  // The hairline along the top: a border in light, the tier's own white ring in dark.
  const dark = tag.endsWith("dark");
  if (dark ? result.border !== "0px" || !result.shadow.includes("0px 0px 0px 1px") : result.border !== "1px")
    failures.push(`${tag}: the top hairline is wrong (border ${result.border})`);
  if (phone && result.height < 44) failures.push(`${tag}: New project is ${result.height}px tall`);
}

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, phone] of [
    ["desktop", 1280, 800, false],
    ["phone", 390, 844, true],
  ]) {
    const tag = `${name}-${theme}`;
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 2,
      isMobile: phone,
      hasTouch: phone,
      colorScheme: theme,
    });
    const tab = await context.newPage();
    const errors = [];
    tab.on("pageerror", (error) => errors.push(String(error)));
    const page = phone
      ? `gallery-shell-phone.html?drawer=1&controls=0&projects=${PROJECTS}&theme=${theme}`
      : `gallery-shell.html?controls=0&projects=${PROJECTS}&theme=${theme}`;
    await tab.goto(`${base}/dev-cards/${page}`, { waitUntil: "load", timeout: 120_000 });
    await tab.waitForSelector(phone ? 'button[aria-label="Menu"]' : '[data-testid="project-selector-trigger"]', {
      timeout: 60_000,
    });
    await tab.evaluate(() => document.fonts.ready);
    await tab.waitForTimeout(600);
    const picker = await openPicker(tab, phone);
    await check(tab, picker, tag, phone);
    await tab.screenshot({ path: path.join(out, `${tag}.png`) });
    await picker.screenshot({ path: path.join(out, `${tag}-picker.png`) });
    console.log("wrote", tag);

    // Escape still closes it.
    await tab.keyboard.press("Escape");
    await tab.waitForTimeout(300);
    if (await picker.isVisible()) failures.push(`${tag}: Escape left the picker open`);
    if (errors.length > 0) failures.push(`${tag}: page errors ${errors.join(" | ")}`);
    await context.close();
  }
}

await browser.close();
if (failures.length > 0) {
  console.log(`FAILED\n${failures.join("\n")}`);
  process.exit(1);
}
console.log("all checks passed");
