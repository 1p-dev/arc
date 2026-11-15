/**
 * Screenshots of the provider account detail modal (`gallery-provider-detail.html`), light and dark, at a desktop
 * width and at 390 px on a touch device: each account's details opened from its Providers row (a Claude Max sign-in
 * with its own name, a ChatGPT Plus sign-in, an OpenAI API key, a SuperGrok sign-in and a keyless Ollama endpoint),
 * the Claude one again with its name being renamed, and the Claude and ChatGPT ones scrolled to their end (`-end`). Those
 * two are also scrolled to their About card and shot on their own (`-about`), with the card measured: whether it is one
 * row under both columns and as wide as them, how many columns its links start in, which links span and over how many,
 * whether any label wraps or any link's icon left its last word, and whether the service status row is the card's last. Each shot logs what a person would notice: the dialog's width and column count,
 * sideways scroll, page errors, and touch targets under 44 px. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-provider-detail.shoot.mjs http://127.0.0.1:3434 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
// A phone's coarse pointer and no hover, which the 44 px targets key on ([@media(pointer:coarse)]).
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});
const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
const ACCOUNTS = [
  ["claude", "anthropic:max"],
  ["chatgpt", "openai-codex:plus"],
  ["api-key", "openai:default"],
  ["supergrok", "xai:supergrok"],
  ["local", "ollama:config"],
];
const url = (theme) => `${base}/dev-cards/gallery-provider-detail.html?theme=${theme}`;

/** What a person would notice in the open dialog. */
async function measure(page, touch) {
  return page.evaluate((touch) => {
    const dialog = document.querySelector("[data-provider-detail]");
    if (!dialog) return { dialog: null };
    const grid = dialog.querySelector("[data-provider-detail-column]")?.parentElement;
    const body = grid?.parentElement;
    const small = [];
    if (touch) {
      for (const el of dialog.querySelectorAll('button, a[href], input')) {
        const box = el.getBoundingClientRect();
        if (box.width === 0) continue;
        // A 32px round control reaches 44px through its ShellTouchReach span.
        const reach = el.querySelector("[data-shell-touch-reach]")?.getBoundingClientRect();
        const h = Math.max(box.height, reach?.height ?? 0);
        const w = Math.max(box.width, reach?.width ?? 0);
        if (Math.min(h, Math.max(w, 44)) < 44) small.push(`${el.getAttribute("aria-label") ?? el.textContent?.trim()}: ${Math.round(w)}x${Math.round(h)}`);
      }
    }
    const rect = dialog.getBoundingClientRect();
    return {
      dialog: { width: Math.round(rect.width), height: Math.round(rect.height), top: Math.round(rect.top) },
      columns: grid ? getComputedStyle(grid).gridTemplateColumns.split(" ").length : 0,
      bodySideways: body ? body.scrollWidth - body.clientWidth : null,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      title: dialog.querySelector("h2")?.textContent,
      // Where each column's first card starts: level when the headings over them match.
      firstCardTops: Array.from(dialog.querySelectorAll("[data-provider-detail-column]")).map((col) =>
        Math.round(col.querySelector("section")?.lastElementChild?.getBoundingClientRect().top ?? -1),
      ),
      refreshButton: Boolean(dialog.querySelector("[data-refresh-usage]")),
      sections: Array.from(dialog.querySelectorAll("h3")).map((h) => h.textContent),
      small,
    };
  }, touch);
}

/** The About card: where its links start, and what sits where. */
async function measureAbout(page) {
  return page.evaluate(() => {
    const dialog = document.querySelector("[data-provider-detail]");
    const links = dialog?.querySelector("[data-provider-links]");
    if (!links) return { about: null };
    const card = links.parentElement;
    const row = dialog.querySelector('[data-provider-detail-row="about"]');
    const columns = Array.from(dialog.querySelectorAll("[data-provider-detail-column]"));
    const anchors = Array.from(links.querySelectorAll("a"));
    const box = (el) => el.getBoundingClientRect();
    // A link's icon is kept with its last word when both sit on the same line.
    const iconApart = anchors
      .filter((a) => {
        const icon = a.querySelector("svg");
        const walker = document.createTreeWalker(a, NodeFilter.SHOW_TEXT);
        let last = null;
        while (walker.nextNode()) if (walker.currentNode.textContent.trim()) last = walker.currentNode;
        if (!icon || !last) return false;
        const range = document.createRange();
        range.selectNodeContents(last);
        const lines = range.getClientRects();
        const line = lines[lines.length - 1];
        const mid = (r) => (r.top + r.bottom) / 2;
        return Math.abs(mid(line) - mid(box(icon))) > 6;
      })
      .map((a) => a.textContent.trim());
    // A label wraps when its boxes start more than half a line apart (the icon sits a few px off the text).
    const wrapped = anchors
      .filter((a) => {
        const range = document.createRange();
        range.selectNodeContents(a);
        const tops = Array.from(range.getClientRects(), (r) => r.top);
        return Math.max(...tops) - Math.min(...tops) > 10;
      })
      .map((a) => a.textContent.trim());
    return {
      about: {
        cardWidth: Math.round(box(card).width),
        // One row across the columns: as wide as the grid they sit in, and below the bottom of each.
        rowWidth: row ? Math.round(box(row).width) : null,
        gridWidth: row ? Math.round(box(row.parentElement).width) : null,
        belowColumns: row ? columns.every((column) => box(row).top >= box(column).bottom) : false,
        columnStarts: [...new Set(anchors.map((a) => Math.round(box(a).left)))].sort((x, y) => x - y),
        rows: new Set(anchors.map((a) => Math.round(box(a).top))).size,
        spans: anchors.filter((a) => a.hasAttribute("data-link-span")).map((a) => `${a.textContent.trim()}: ${a.dataset.linkSpan}`),
        wrapped,
        iconApart,
        sideways: links.scrollWidth - links.clientWidth,
        rowsInCard: Array.from(card.children).map((row) =>
          row.hasAttribute("data-provider-links") ? "links" : row.hasAttribute("data-provider-terms") ? "terms" : row.textContent.includes("Service status") ? "status" : "?",
        ),
      },
    };
  });
}

/** The About card and the synced line under it, scrolled into the dialog's view. */
async function shootAbout(page, file) {
  const section = page.locator("[data-provider-detail] section", { has: page.locator("[data-provider-links]") });
  await section.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(150);
  const clip = await section.evaluate((el) => {
    const parts = [el, el.nextElementSibling].filter(Boolean).map((node) => node.getBoundingClientRect());
    const top = Math.min(...parts.map((r) => r.top)) - 16;
    const bottom = Math.max(...parts.map((r) => r.bottom)) + 16;
    const left = Math.min(...parts.map((r) => r.left)) - 16;
    const right = Math.max(...parts.map((r) => r.right)) + 16;
    return { x: Math.max(0, left), y: Math.max(0, top), width: right - Math.max(0, left), height: bottom - Math.max(0, top) };
  });
  await page.screenshot({ path: file, clip });
}

async function openDetails(page, id) {
  // A real click at the control's left edge (the rank), clear of the row's name, which is a rename button (44px tall
  // on a touch screen). A pointer click, so the dialog opens without a keyboard focus ring.
  await page.locator(`[data-routing-row="${id}"] [role="button"][aria-label$=": details"]`).click({ position: { x: 6, y: 10 } });
  await page.locator("[data-provider-detail]").waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(450);
}

async function closeDetails(page) {
  await page.keyboard.press("Escape");
  await page.locator("[data-provider-detail]").waitFor({ state: "detached" });
}

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, touch] of SIZES) {
    const context = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: theme, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    const tag = `${name}-${theme}`;

    await page.goto(url(theme), { waitUntil: "networkidle" });
    await page.waitForSelector("body[data-gallery-ready]");
    for (const [, id] of ACCOUNTS) await page.locator(`[data-routing-row="${id}"]`).waitFor();

    for (const [label, id] of ACCOUNTS) {
      await openDetails(page, id);
      await page.screenshot({ path: path.join(out, `${tag}-${label}.png`) });
      console.log(JSON.stringify({ shot: `${tag}-${label}`, ...(await measure(page, touch)) }));
      if (label === "claude" || label === "chatgpt") {
        await shootAbout(page, path.join(out, `${tag}-${label}-about.png`));
        console.log(JSON.stringify({ shot: `${tag}-${label}-about`, ...(await measureAbout(page)) }));
        // Down to the About row under both columns (on a phone, after the stacked columns) and the sync time.
        await page.evaluate(() => {
          const body = document.querySelector("[data-provider-detail-column]")?.parentElement?.parentElement;
          if (body) body.scrollTop = body.scrollHeight;
        });
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(out, `${tag}-${label}-end.png`) });
        await page.evaluate(() => {
          const body = document.querySelector("[data-provider-detail-column]")?.parentElement?.parentElement;
          if (body) body.scrollTop = 0;
        });
      }
      if (label === "claude") {
        // Renamed in place: a press on the name opens the field over the title.
        await page.getByRole("button", { name: "Rename connection" }).click();
        await page.getByRole("textbox", { name: "Connection name" }).waitFor();
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(out, `${tag}-${label}-renaming.png`) });
        console.log(JSON.stringify({ shot: `${tag}-${label}-renaming`, ...(await measure(page, touch)) }));
        // Escape leaves the field, not the dialog.
        await page.keyboard.press("Escape");
        await page.waitForTimeout(150);
        const stillOpen = await page.locator("[data-provider-detail]").count();
        const focused = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
        console.log(JSON.stringify({ check: `${tag}-escape-in-field`, dialogOpen: stillOpen === 1, focused }));
      }
      await closeDetails(page);
    }

    console.log(JSON.stringify({ tag, errors }));
    await context.close();
  }
}
await browser.close();
await phoneBrowser.close();
