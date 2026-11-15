/**
 * Shoots the MCP page's Signed connections tab (gallery-mcp-signed-connections.tsx): the whole page and the
 * section at a desktop width and at 390 px on a touch device, light and dark, in every state (full, empty, identity
 * unavailable, error, loading, offline); then the add form, opened in the tab and filled for Meme, a row opened in
 * place to edit, the remove question,
 * a switch turned on, and Try again after a failed read, with what each wrote. It also checks what a screenshot
 * cannot: every control has a name, nothing scrolls sideways, and on a phone every button in the section, its form
 * and its remove question takes at least a 44 px press. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-mcp-signed-connections.shoot.mjs http://127.0.0.1:3434 /path/to/out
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

const SECTION = 'section[aria-labelledby="signed-connections-title"]';
const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
const STATES = ["full", "empty", "unavailable", "error", "loading", "offline"];
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

async function open(context, query) {
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  tab.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await tab.goto(`${base}/dev-cards/gallery-mcp-signed-connections.html?${query}`, { waitUntil: "networkidle" });
  await tab.waitForSelector("body[data-gallery-ready]");
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(400);
  return { tab, errors };
}

/** The viewport grows to the page's height, so the whole page and the whole section are in one picture. */
async function growToPage(tab, width) {
  const height = await tab.evaluate(() => {
    const scroller = document.querySelector(".page-backdrop");
    return Math.max(scroller?.scrollHeight ?? 0, document.body.scrollHeight);
  });
  await tab.setViewportSize({ width, height: Math.min(Math.max(height, 600), 8000) });
  await tab.waitForTimeout(250);
}

async function shoot(tab, file, locator) {
  await (locator ?? tab).screenshot({ path: path.join(out, file) });
  console.log("wrote", file);
}

/** What a screenshot cannot show: names, sideways scroll, and on a phone a 44 px press for the section's buttons. */
async function checks(tab, tag, phone, scope = SECTION) {
  const result = await tab.evaluate(
    ({ isPhone, root }) => {
      // Hidden form mirrors (Radix's bubble inputs) are aria-hidden and never reached by a person.
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden" && !el.closest('[aria-hidden="true"]');
      };
      const named = (el) =>
        (el.getAttribute("aria-label") ?? "").trim() ||
        [...(el.labels ?? [])].map((label) => label.textContent ?? "").join("").trim() ||
        (el.getAttribute("aria-labelledby") ? "labelled" : "") ||
        (el.textContent ?? "").trim() ||
        (el.getAttribute("title") ?? "").trim();
      const scopes = [...document.querySelectorAll(root)];
      const inScope = (selector) => scopes.flatMap((node) => [...node.querySelectorAll(selector)]).filter(visible);
      const unnamed = inScope('button, a[href], input, textarea, [role="button"], [role="switch"]')
        .filter((el) => !(["INPUT", "TEXTAREA"].includes(el.tagName) ? el.getAttribute("aria-label") || el.id : named(el)))
        .map((el) => el.outerHTML.slice(0, 120));
      // A switch's press is the box that wraps it, when there is one; a bare switch is measured itself.
      const target = (el) => (el.getAttribute("role") === "switch" ? (el.closest("[data-signed-switch-target]") ?? el) : el);
      const small = isPhone
        ? inScope('button, a[href], [role="switch"]')
            .filter((el) => target(el).getBoundingClientRect().height < 43.5)
            .map((el) => {
              const r = target(el).getBoundingClientRect();
              return `${el.getAttribute("aria-label") ?? el.textContent?.trim()} ${Math.round(r.width)}x${Math.round(r.height)}`;
            })
        : [];
      const scroller = document.querySelector(".page-backdrop");
      const overflow = Math.max(
        document.documentElement.scrollWidth - window.innerWidth,
        scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
      );
      const outside = scopes
        .map((node) => node.getBoundingClientRect())
        .filter((r) => r.left < -0.5 || r.right > window.innerWidth + 0.5)
        .map((r) => `${Math.round(r.left)}..${Math.round(r.right)}`);
      return { unnamed, small, overflow, outside };
    },
    { isPhone: phone, root: scope },
  );
  console.log(JSON.stringify({ tag, ...result }));
  if (result.unnamed.length > 0) failures.push(`${tag}: unnamed controls ${result.unnamed.join(" | ")}`);
  if (result.small.length > 0) failures.push(`${tag}: targets under 44 px ${result.small.join(", ")}`);
  if (result.overflow > 1) failures.push(`${tag}: scrolls sideways by ${result.overflow}px`);
  if (result.outside.length > 0) failures.push(`${tag}: runs past the window ${result.outside.join(", ")}`);
}

const writes = (tab) => tab.evaluate(() => window.__writes.map((w) => ({ method: w.method, ...w.params })));

for (const [size, width, height, touch] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const theme of ["light", "dark"]) {
    for (const state of STATES) {
      const { tab, errors } = await open(context, `state=${state}&theme=${theme}`);
      const tag = `${state}-${size}-${theme}`;
      await checks(tab, tag, touch);
      await growToPage(tab, width);
      if (state === "full") await shoot(tab, `page-${tag}.png`);
      await shoot(tab, `${tag}.png`, tab.locator(SECTION));
      const relevant = errors.filter((text) => !(state === "error" && /config could not be read/.test(text)));
      if (relevant.length > 0) failures.push(`${tag}: ${relevant.join(" | ")}`);
      await tab.close();
    }
  }

  const theme = size === "phone" ? "dark" : "light";
  const tag = (move) => `${move}-${size}-${theme}`;

  {
    // Add, filled for Meme from its button: the form opens in the tab, then Save, which writes exactly Meme.
    const { tab } = await open(context, `state=empty&theme=${theme}`);
    await tab.locator(SECTION).getByRole("button", { name: /^Add/ }).first().click();
    const form = tab.getByRole("form", { name: "Add a signed connection" });
    await form.waitFor();
    await tab.waitForTimeout(300);
    if ((await tab.getByRole("dialog").count()) > 0) failures.push(`${tag("add")}: the form opened as a dialog`);
    await growToPage(tab, width);
    await shoot(tab, `${tag("add-blank")}.png`);
    await form.getByRole("button", { name: "Meme" }).click();
    await tab.waitForTimeout(200);
    await checks(tab, tag("add-form"), touch, "[data-signed-form]");
    await shoot(tab, `${tag("add-meme")}.png`);
    await form.getByRole("button", { name: "Save" }).click();
    await tab.waitForTimeout(600);
    const wrote = await writes(tab);
    console.log(JSON.stringify({ move: tag("add"), wrote }));
    if (!(wrote.length === 1 && wrote[0].id === "meme" && wrote[0].mcpPath === "/owner/mcp")) failures.push(`${tag("add")} wrote ${JSON.stringify(wrote)}`);
    await growToPage(tab, width);
    await shoot(tab, `${tag("after-add")}.png`, tab.locator(SECTION));
    await tab.close();
  }

  {
    // Edit Meme: its row opens in place, the ID fixed and the server's path filled in; Escape closes it.
    const { tab } = await open(context, `state=full&theme=${theme}`);
    await tab.getByRole("button", { name: "Edit Meme" }).click();
    await tab.getByRole("form", { name: "Edit Meme" }).waitFor();
    await tab.waitForTimeout(300);
    await checks(tab, tag("edit-form"), touch, "[data-signed-form]");
    await growToPage(tab, width);
    await shoot(tab, `${tag("edit")}.png`);
    await tab.keyboard.press("Escape");
    await tab.waitForTimeout(300);
    if ((await tab.getByRole("form").count()) > 0) failures.push(`${tag("edit")}: Escape left the form open`);

    // Remove asks first, naming what goes.
    await tab.getByRole("button", { name: "Remove Meme" }).click();
    await tab.getByRole("alertdialog").waitFor();
    await tab.waitForTimeout(300);
    await checks(tab, tag("remove-question"), touch, '[role="alertdialog"]');
    await shoot(tab, `${tag("remove-question")}.png`);
    await tab.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
    await tab.waitForTimeout(300);

    // The switch turns Partner analytics on, sending its fields with enabled true and no MCP path.
    await tab.getByRole("switch", { name: "Partner analytics enabled" }).click();
    await tab.waitForTimeout(500);
    const wrote = await writes(tab);
    console.log(JSON.stringify({ move: tag("switch"), wrote }));
    if (!(wrote.length === 1 && wrote[0].id === "partner" && wrote[0].enabled === true && !("mcpPath" in wrote[0]))) {
      failures.push(`${tag("switch")} wrote ${JSON.stringify(wrote)}`);
    }
    await growToPage(tab, width);
    await shoot(tab, `${tag("after-switch")}.png`, tab.locator(SECTION));
    await tab.close();
  }

  {
    // A failed read, then Try again, which reads once more and draws the list.
    const { tab } = await open(context, `state=error&theme=${theme}`);
    const retry = tab.locator(SECTION).getByRole("button", { name: "Try again" });
    if ((await retry.count()) > 0) {
      const before = await tab.evaluate(() => window.__reads.length);
      await tab.evaluate(() => window.__heal());
      await retry.click();
      await tab.waitForTimeout(500);
      const after = await tab.evaluate(() => window.__reads.length);
      const rows = await tab.locator("[data-signed-destination]").count();
      console.log(JSON.stringify({ move: tag("retry"), reads: after - before, rows }));
      if (after - before !== 1 || rows !== 3) failures.push(`${tag("retry")}: ${after - before} reads, ${rows} rows`);
      await growToPage(tab, width);
      await shoot(tab, `${tag("after-retry")}.png`, tab.locator(SECTION));
    } else {
      console.log(JSON.stringify({ move: tag("retry"), note: "no Try again button" }));
    }
    await tab.close();
  }
  await context.close();
}

await browser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures.length > 0 ? 1 : 0);
