/**
 * Shoots the chat's Share dialog (gallery-share-dialog.tsx) and the public read-only page a copy is served as: the
 * dialog's two choices in each state (nothing shared, a live copy, a share with members and a request waiting, a
 * hosted chat), each choice opened, at a desktop width and at 390 px on a touch device, light and dark; Make link
 * for a copy, with what it wrote; and the read-only page itself, light and dark, desktop and phone. It also checks
 * what a screenshot cannot: every control in the dialog has a name and nothing scrolls sideways. Run vite from `ui/`
 * on a free port, then:
 *
 *   node dev-cards/gallery-share-dialog.shoot.mjs http://127.0.0.1:3434 /path/to/out [page.html ...]
 *
 * Each `page.html` is a read-only page the runtime's renderer drew from a made-up snapshot; it is served at a made-up
 * address with a stand-in picture for its files. Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the
 * dev machine. Exits 1 when a check fails.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
const pages = process.argv.slice(4);
mkdirSync(out, { recursive: true });

const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
const SCENES = [
  ["new", null],
  ["new", "agents"],
  ["copy", null],
  ["live", null],
  ["agents", null],
  ["agents", "copy"],
  ["hosted", null],
];
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });

async function open(context, query) {
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  await tab.goto(`${base}/dev-cards/gallery-share-dialog.html?${query}`, { waitUntil: "load", timeout: 120_000 });
  await tab.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
  await tab.waitForSelector("[data-share-dialog]", { timeout: 30_000 });
  await tab.waitForTimeout(600);
  return { tab, errors };
}

async function checks(tab, tag) {
  const result = await tab.evaluate(() => {
    const dialog = document.querySelector("[data-share-dialog]");
    if (!dialog) return { missing: true };
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    };
    const named = (el) =>
      (el.getAttribute("aria-label") ?? "").trim() ||
      (el.getAttribute("aria-labelledby") ? "labelled" : "") ||
      (el.textContent ?? "").trim() ||
      (el.getAttribute("title") ?? "").trim();
    const controls = [...dialog.querySelectorAll('button, a[href], input, select, [role="radio"], [role="switch"]')].filter(visible);
    const unnamed = controls
      .filter((el) => !(["INPUT", "SELECT"].includes(el.tagName) ? el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.id : named(el)))
      .map((el) => el.outerHTML.slice(0, 120));
    const body = dialog.querySelector("[data-share-dialog-body]");
    const overflow = Math.max(dialog.scrollWidth - dialog.clientWidth, body ? body.scrollWidth - body.clientWidth : 0);
    const small = controls
      .filter((el) => el.tagName === "BUTTON" && el.getBoundingClientRect().height < 31.5)
      .map((el) => `${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 30)} ${Math.round(el.getBoundingClientRect().height)}`);
    return { unnamed, overflow, small };
  });
  console.log(JSON.stringify({ tag, ...result }));
  if (result.missing) failures.push(`${tag}: no dialog`);
  if (result.unnamed?.length > 0) failures.push(`${tag}: unnamed controls ${result.unnamed.join(" | ")}`);
  if (result.overflow > 1) failures.push(`${tag}: scrolls sideways by ${result.overflow}px`);
}

for (const [size, width, height, touch] of SIZES) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const [scenario, pick] of SCENES) {
    for (const theme of ["light", "dark"]) {
      const { tab, errors } = await open(context, `scenario=${scenario}&theme=${theme}`);
      if (pick) {
        await tab.locator(`[data-share-choice="${pick}"]`).click();
        await tab.waitForTimeout(400);
      }
      const tag = `${scenario}${pick ? `-${pick}` : ""}-${size}-${theme}`;
      await checks(tab, tag);
      if (errors.length > 0) failures.push(`${tag}: page errors ${errors.join(" | ")}`);
      await tab.screenshot({ path: path.join(out, `dialog-${tag}.png`) });
      console.log("wrote", `dialog-${tag}.png`);
      await tab.close();
    }
  }
  await context.close();
}

for (const [size, width, height, touch] of SIZES) {
  // Make link for a read-only copy, with the settings chosen: one shares.create of kind readonly, then the new link in
  // view with the keyboard on Copy link (Frank, 2026-11-16), scrolled from the bottom of the form.
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  const { tab } = await open(context, "scenario=new");
  await tab.getByRole("switch", { name: "Show me as Operator" }).click();
  await tab.evaluate(() => {
    const body = document.querySelector("[data-share-dialog-body]");
    if (body) body.scrollTop = body.scrollHeight;
  });
  await tab.getByRole("button", { name: "Make link" }).click();
  await tab.waitForTimeout(1200);
  const wrote = await tab.evaluate(() => window.__writes);
  const landed = await tab.evaluate(() => {
    const block = document.querySelector("[data-share-link-block]");
    const body = document.querySelector("[data-share-dialog-body]");
    if (!block || !body) return { block: false };
    const b = block.getBoundingClientRect();
    const v = body.getBoundingClientRect();
    return { block: true, inView: b.top >= v.top - 1 && b.bottom <= v.bottom + 1, focused: document.activeElement?.hasAttribute("data-share-link-copy") ?? false };
  });
  console.log(JSON.stringify({ move: `make-copy-${size}`, wrote, landed }));
  const create = wrote.find((w) => w.method === "shares.create");
  if (!create || create.params.kind !== "readonly" || create.params.operatorLabel !== "operator" || "access" in create.params) {
    failures.push(`make-copy wrote ${JSON.stringify(wrote)}`);
  }
  if (!landed.block || !landed.inView || !landed.focused) failures.push(`make-copy-${size}: link not in view or Copy link not focused ${JSON.stringify(landed)}`);
  await tab.screenshot({ path: path.join(out, `dialog-made-copy-${size}.png`) });
  console.log("wrote", `dialog-made-copy-${size}.png`);
  await tab.close();
  await context.close();
}

if (pages.length > 0) {
  // The public page: served at a made-up address, its files a stand-in picture, nothing else reachable.
  const picture = await (async () => {
    const context = await browser.newContext({ viewport: { width: 640, height: 400 } });
    const tab = await context.newPage();
    await tab.setContent(
      '<div style="width:640px;height:400px;background:linear-gradient(135deg,#f4c7b8,#c7d7f4 55%,#c9e4c5);display:flex;align-items:center;justify-content:center;font:600 28px system-ui;color:#262523">Shoot plan, page 1</div>',
    );
    const buffer = await tab.screenshot();
    await context.close();
    return buffer;
  })();
  for (const [index, file] of pages.entries()) {
    const html = readFileSync(file, "utf8");
    for (const [size, width, height, touch] of SIZES) {
      for (const scheme of ["light", "dark"]) {
        const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2, colorScheme: scheme });
        const outside = [];
        await context.route("**/*", (route) => {
          const url = new URL(route.request().url());
          if (url.host !== "p1.example") {
            outside.push(url.href);
            return route.abort();
          }
          if (/\/f\/\d+$/.test(url.pathname)) return route.fulfill({ status: 200, contentType: "image/png", body: picture });
          return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
        });
        const tab = await context.newPage();
        await tab.goto(`https://p1.example/__a2a__/read/${"M".repeat(43)}`, { waitUntil: "load" });
        await tab.waitForTimeout(400);
        const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        if (overflow > 1) failures.push(`page-${index}-${size}-${scheme}: scrolls sideways by ${overflow}px`);
        if (outside.length > 0) failures.push(`page-${index}: asked for ${outside.join(", ")}`);
        const name = `readonly-page-${index + 1}-${size}-${scheme}.png`;
        await tab.screenshot({ path: path.join(out, name), fullPage: true });
        console.log("wrote", name);
        await context.close();
      }
    }
  }
}

await browser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures.length > 0 ? 1 : 0);
