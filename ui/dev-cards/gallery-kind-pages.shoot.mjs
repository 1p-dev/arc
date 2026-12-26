/**
 * Shoots the kind pages' gallery (gallery-kind-pages.tsx): every kind's page at a desktop width and at 390 px on a touch
 * device, light, and two pages dark; a row's options open on two pages at both sizes in both themes; Image Models' Turned
 * off section at both sizes in both themes; then a drag, the question before a row that bills, Turn off and Turn back
 * on, the voice model menu and the keyboard move, with what each wrote. It also checks what a screenshot cannot: every control has a name, nothing
 * scrolls sideways, and on a phone every control on the list is at least 44 px. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-kind-pages.shoot.mjs http://127.0.0.1:3434 /path/to/out
 *
 * SHOOT_PAGES=vision,voice-speaks shoots only those pages, with their checks, and skips the moves.
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. Exits 1 when a check fails.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const ALL_PAGES = ["decision", "web-search", "images", "vision", "voice-speaks", "voice-text", "voice-calls", "embedding"];
const only = process.env.SHOOT_PAGES?.split(",").filter(Boolean);
const PAGES = only ? ALL_PAGES.filter((page) => only.includes(page)) : ALL_PAGES;
const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

async function open(context, page, theme) {
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  tab.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await tab.goto(`${base}/dev-cards/gallery-kind-pages.html?page=${page}&theme=${theme}`, { waitUntil: "networkidle" });
  await tab.waitForSelector("body[data-gallery-ready]");
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(400);
  return { tab, errors };
}

/** The whole page: the scroll container's height becomes the viewport's, so nothing below the fold is cut. */
async function shootWhole(tab, width, file) {
  const height = await tab.evaluate(() => {
    const scroller = document.querySelector(".page-backdrop");
    return Math.max(scroller?.scrollHeight ?? 0, document.body.scrollHeight);
  });
  await tab.setViewportSize({ width, height: Math.min(Math.max(height, 600), 6000) });
  await tab.waitForTimeout(200);
  await tab.screenshot({ path: path.join(out, file) });
  console.log("wrote", file);
}

/** What a screenshot cannot show: names, sideways scroll, and on a phone 44 px targets on the lists. */
async function checks(tab, tag, phone) {
  const result = await tab.evaluate((isPhone) => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    };
    const named = (el) =>
      (el.getAttribute("aria-label") ?? "").trim() ||
      (el.getAttribute("aria-labelledby") ? "labelled" : "") ||
      (el.textContent ?? "").trim() ||
      (el.getAttribute("title") ?? "").trim();
    const controls = [...document.querySelectorAll('button, a[href], [role="button"], [role="menuitem"]')].filter(visible);
    const unnamed = controls.filter((el) => !named(el)).map((el) => el.outerHTML.slice(0, 120));
    const small = isPhone
      ? [...document.querySelectorAll('[data-kind-lists] button, [data-kind-lists] [role="button"], [data-add-provider] a, [data-voice-picks] button')]
          .filter(visible)
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.height < 43.5 || r.width < 43.5;
          })
          .map((el) => `${el.getAttribute("aria-label") ?? el.textContent?.trim()} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}`)
      : [];
    const scroller = document.querySelector(".page-backdrop");
    const overflow = Math.max(document.documentElement.scrollWidth - window.innerWidth, scroller ? scroller.scrollWidth - scroller.clientWidth : 0);
    const rightNow = [...document.querySelectorAll('[role="group"]')].filter((el) => el.textContent?.startsWith("Right now")).length;
    return { unnamed, small, overflow, rightNow };
  }, phone);
  console.log(JSON.stringify({ tag, ...result }));
  if (result.unnamed.length > 0) failures.push(`${tag}: unnamed controls ${result.unnamed.join(" | ")}`);
  if (result.small.length > 0) failures.push(`${tag}: targets under 44 px ${result.small.join(", ")}`);
  if (result.overflow > 1) failures.push(`${tag}: scrolls sideways by ${result.overflow}px`);
  // Voice > Services says what each service does now in its own row, so its lists have no Right now.
  if (result.rightNow === 0 && !tag.startsWith("voice-")) failures.push(`${tag}: no Right now`);
}

for (const [size, width, height, touch] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const page of PAGES) {
    const { tab, errors } = await open(context, page, "light");
    const tag = `${page}-${size}`;
    await checks(tab, tag, touch);
    await shootWhole(tab, width, `${tag}.png`);
    if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
    await tab.close();
  }
  for (const page of ["images", "voice-speaks"].filter((page) => PAGES.includes(page))) {
    const { tab } = await open(context, page, "dark");
    await shootWhole(tab, width, `${page}-${size}-dark.png`);
    await tab.close();
  }
  await context.close();
}

// A row's options open (Frank, 2026-11-15: "an options dropdown like have on accounts"): a row below the line on Image
// Models, one above it on Decision Models, each at both sizes in both themes, with the tiles each should hold.
const OPTIONS_SHOTS = [
  ["images", "gpt-image-1", ["Use automatically", "Turn off for making images"]],
  ["decision", "GPT-6 Luna Decisions", ["Stop using automatically", "Turn off for decisions"]],
].filter(([page]) => PAGES.includes(page));
for (const [size, width, height, touch] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const [page, name, tiles] of OPTIONS_SHOTS) {
    for (const theme of ["light", "dark"]) {
      const { tab, errors } = await open(context, page, theme);
      const trigger = tab.getByRole("button", { name: `Options: ${name}` });
      await trigger.scrollIntoViewIfNeeded();
      if (touch) await trigger.tap();
      else await trigger.click();
      const panel = tab.getByRole("group", { name: `Options: ${name}` });
      await panel.waitFor();
      await tab.waitForTimeout(300);
      const held = await panel.getByRole("button").evaluateAll((buttons) => buttons.map((b) => b.getAttribute("aria-label")));
      const box = await trigger.boundingBox();
      const tag = `${page}-${size}-${theme}-options`;
      console.log(JSON.stringify({ tag, held, trigger: box && `${Math.round(box.width)}x${Math.round(box.height)}` }));
      if (JSON.stringify(held) !== JSON.stringify(tiles)) failures.push(`${tag}: options ${JSON.stringify(held)}`);
      if (touch && box && (box.width < 43.5 || box.height < 43.5)) failures.push(`${tag}: options trigger under 44 px`);
      await tab.screenshot({ path: path.join(out, `${tag}.png`) });
      console.log("wrote", `${tag}.png`);
      if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
      await tab.close();
    }
  }
  await context.close();
}

// The models turned off for a kind, at the foot of Image Models: collapsed, then open, at both sizes in both themes.
for (const [size, width, height, touch] of SIZES.filter(() => PAGES.includes("images"))) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const theme of ["light", "dark"]) {
    const { tab, errors } = await open(context, "images", theme);
    const trigger = tab.getByRole("button", { name: "Turned off (2)" });
    await trigger.scrollIntoViewIfNeeded();
    const tag = `images-${size}-${theme}-turned-off`;
    await tab.screenshot({ path: path.join(out, `${tag}-collapsed.png`) });
    if (touch) await trigger.tap();
    else await trigger.click();
    await tab.getByRole("list", { name: "Turned off for making images" }).waitFor();
    await tab.waitForTimeout(300);
    await checks(tab, tag, touch);
    const box = await trigger.boundingBox();
    if (touch && box && box.height < 43.5) failures.push(`${tag}: Turned off trigger under 44 px`);
    await tab.screenshot({ path: path.join(out, `${tag}.png`) });
    console.log("wrote", `${tag}.png`);
    if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
    await tab.close();
  }
  await context.close();
}

if (only) {
  await browser.close();
  console.log(JSON.stringify({ failures }));
  process.exit(failures.length > 0 ? 1 : 0);
}

// The moves, on a desktop.
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
const writes = (tab) => tab.evaluate(() => window.__writes.map((w) => ({ method: w.method, ...w.params })));

{
  // A drag: GPT-6 Luna above Jev. It writes the order and no switch.
  const { tab } = await open(context, "decision", "light");
  const grip = await tab.getByRole("button", { name: "Reorder GPT-6 Luna Decisions, or press for options" }).boundingBox();
  const first = await tab.getByRole("button", { name: "Reorder Jev 1.13, or press for options" }).boundingBox();
  await tab.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await tab.mouse.down();
  await tab.mouse.move(grip.x + 20, grip.y + grip.height / 2 - 6, { steps: 3 });
  await tab.mouse.move(grip.x + 20, first.y + 4, { steps: 10 });
  await tab.screenshot({ path: path.join(out, "decision-desktop-drag.png") });
  await tab.mouse.up();
  await tab.waitForTimeout(400);
  const wrote = await writes(tab);
  console.log(JSON.stringify({ move: "drag", wrote }));
  if (!(wrote.length === 1 && wrote[0].method === "routing.kind.order.set" && wrote[0].order[0] === "openai/gpt-6-luna")) {
    failures.push(`drag wrote ${JSON.stringify(wrote)}`);
  }
  await tab.screenshot({ path: path.join(out, "decision-desktop-after-drag.png") });

  // The keyboard: Alt and Down on the first grip moves it, and the status line says where it went.
  await tab.getByRole("button", { name: "Reorder GPT-6 Luna Decisions, or press for options" }).focus();
  await tab.keyboard.press("Alt+ArrowDown");
  await tab.waitForTimeout(400);
  const status = await tab.locator('[data-kind-lists] [role="status"]').first().textContent();
  console.log(JSON.stringify({ move: "keyboard", status }));
  if (!/GPT-6 Luna Decisions: used automatically, position 2/.test(status ?? "")) failures.push(`keyboard status: ${status}`);
  await tab.close();
}

{
  // A row that bills asks once before it is used automatically; Keep writes nothing.
  const { tab } = await open(context, "images", "light");
  await tab.getByRole("button", { name: "Options: gpt-image-1" }).click();
  await tab.getByRole("group", { name: "Options: gpt-image-1" }).getByRole("button", { name: "Use automatically" }).click();
  await tab.getByRole("alertdialog").waitFor();
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "images-desktop-asks.png") });
  await tab.getByRole("button", { name: "Keep it for when I pick it" }).click();
  await tab.waitForTimeout(300);
  const wrote = await writes(tab);
  console.log(JSON.stringify({ move: "asks-then-keeps", wrote }));
  if (wrote.length !== 0) failures.push(`a kept row wrote ${JSON.stringify(wrote)}`);
  await tab.close();
}

{
  // Turn off for making images: one "off" switch and no order, no question; the row leaves both lists and joins
  // Turned off. Turn back on puts back the switch it had, none here, so it comes back below the line where its
  // account kept it.
  const { tab } = await open(context, "images", "light");
  await tab.getByRole("button", { name: "Options: gpt-image-1" }).click();
  await tab.getByRole("group", { name: "Options: gpt-image-1" }).getByRole("button", { name: "Turn off for making images" }).click();
  await tab.getByRole("button", { name: "Turned off (3)" }).waitFor();
  const off = await writes(tab);
  console.log(JSON.stringify({ move: "turn-off", wrote: off }));
  if (!(off.length === 1 && off[0].method === "routing.model.setSwitch" && off[0].switch === "off" && off[0].modelKey === "openai/gpt-image-1")) {
    failures.push(`turn off wrote ${JSON.stringify(off)}`);
  }
  if ((await tab.locator('[data-routing-row="openai/gpt-image-1"]').count()) !== 0) failures.push("a row turned off is still in a list");
  await tab.getByRole("button", { name: "Turned off (3)" }).click();
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "images-desktop-after-turn-off.png") });
  await tab.getByRole("button", { name: "Turn back on: gpt-image-1" }).click();
  await tab.locator('[data-routing-row="openai/gpt-image-1"]').waitFor();
  const back = (await writes(tab)).slice(1);
  console.log(JSON.stringify({ move: "turn-back-on", wrote: back }));
  if (!(back.length === 1 && back[0].switch === null && back[0].modelKey === "openai/gpt-image-1")) {
    failures.push(`turn back on wrote ${JSON.stringify(back)}`);
  }
  const place = await tab.locator('[data-routing-row="openai/gpt-image-1"]').getAttribute("data-place");
  if (place !== "notRoutable") failures.push(`turned back on into ${place}`);
  await tab.close();
}

{
  // The voice model on a provider's row.
  const { tab } = await open(context, "voice-speaks", "light");
  await tab.getByRole("button", { name: /^Voice model for OpenAI/ }).click();
  await tab.getByRole("menu").waitFor();
  await tab.waitForTimeout(250);
  await tab.screenshot({ path: path.join(out, "voice-speaks-desktop-voice-model.png") });
  await tab.close();
}

{
  // A phone: the question as a sheet-sized dialog.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  const { tab } = await open(phone, "images", "light");
  await tab.getByRole("button", { name: "Options: gpt-image-1" }).tap();
  await tab.getByRole("group", { name: "Options: gpt-image-1" }).getByRole("button", { name: "Use automatically" }).tap();
  await tab.getByRole("alertdialog").waitFor();
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "images-phone-asks.png") });
  await tab.close();
  await phone.close();
}

await context.close();
await browser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures.length > 0 ? 1 : 0);
