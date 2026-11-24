/**
 * A real-browser check of the thread layout (gallery-thread-layout.tsx), as an operator would see it: for show, compact
 * and hide, a chat with a teammate exchange (`thread=steps`, names showing) and a chat with only the operator and the
 * agent (`thread=solo`), on a page (1280 wide) and a phone (390 wide), light theme. Run vite from `ui/` on a free port
 * first (`VITE_NO_HTTPS=1 npx vite --port 3441 --strictPort`), then, from `ui/`:
 *
 *   PR=1|2 node dev-cards/gallery-thread-layout.check.mjs http://127.0.0.1:3441 <out dir> <label>
 *
 * Per case it checks that the words are on screen, that nothing is empty or doubled (no footer-only rows and one footer
 * per turn in compact and hide), that the control for the messages between agents is where the PR puts it (`PR=1`: a
 * line or marker in the flow; `PR=2`: a chip), which names show, and that the console holds no error. It writes a
 * screenshot per case and `<label>-check.json`, prints it, and exits 1 on any failure. The gallery stands in for a live
 * gateway. The browser is Playwright's own Chromium.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3441";
const out = path.resolve(process.argv[3] ?? "thread-layout-check");
const label = process.argv[4] ?? "check";
const pr = process.env.PR === "1" ? 1 : 2;
mkdirSync(out, { recursive: true });

const VIEWS = {
  page: { viewport: { width: 1280, height: 780 } },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
};
/** Show draws every card of the long turn, so the shot is taller: the whole chat is in it. */
const tall = (view, thread, mode) => (thread === "steps" && mode === "show" ? { ...VIEWS[view], viewport: { width: VIEWS[view].viewport.width, height: view === "page" ? 1500 : 1800 } } : VIEWS[view]);
const AVATAR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="#d9d4cc"/></svg>';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const WORDS = {
  steps: ["Ask the reviewer to check the branch", "Reviewer approved with two nits"],
  solo: ["Ask the reviewer to check the branch", "Nobody else is in this chat"],
};
const CARD_WORDS = ["Please review branch X", "Looks good, two nits.", "Thanks, merging after nits."];

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const result = { label, base, pr, at: new Date().toISOString(), cases: {}, failures: [], ok: true };

async function check(thread, mode, view, open) {
  const key = `${thread}-${mode}-${view}${open ? "-open" : ""}`;
  const errors = [];
  const context = await browser.newContext({ ...tall(view, thread, mode), colorScheme: "light" });
  await context.route("**/__avatars__/**", (route) => route.fulfill({ status: 200, contentType: "image/svg+xml", body: AVATAR }));
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`pageerror: ${String(error).slice(0, 300)}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text().slice(0, 300)}`);
  });
  page.on("requestfailed", (request) => errors.push(`requestfailed: ${request.url().slice(0, 200)}`));
  const query = new URLSearchParams({ mode, theme: "light", thread });
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(`${base}/dev-cards/gallery-thread-layout.html?${query}`, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  const last = WORDS[thread][1];
  await page.waitForFunction((text) => document.body.innerText.includes(text), last, { timeout: 60_000 });
  await sleep(900);
  if (open) {
    await page.locator("[data-team-chat-run]").first().click();
    await sleep(700);
  }
  const facts = await page.evaluate(() => {
    const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
    const names = [...document.querySelectorAll("button[title$=\"'s page\"], .text-xs.font-semibold")]
      .filter(visible)
      .map((el) => (el.textContent ?? "").trim())
      .filter(Boolean);
    const control = document.querySelector("[data-team-chat-run]");
    return {
      text: document.body.innerText,
      footers: document.querySelectorAll("[data-progress-slot]").length,
      footerOnlyRows: document.querySelectorAll("[data-reply-steps-only]").length,
      lines: document.querySelectorAll("[data-team-chat-run]:not([data-team-chat-chip])").length,
      chips: document.querySelectorAll("[data-team-chat-chip]").length,
      controlLabel: control?.getAttribute("aria-label") ?? null,
      names: [...new Set(names)],
      nameButtons: [...document.querySelectorAll("button[title$=\"'s page\"]")].map((el) => ({ title: el.getAttribute("title"), text: (el.textContent ?? "").trim(), visible: visible(el) })),
      scrollWidth: document.documentElement.scrollWidth,
      chip: (() => {
        const chip = document.querySelector("[data-team-chat-chip]");
        const footer = document.querySelector("[data-progress-slot]");
        if (!chip || !footer) return null;
        const box = (el) => {
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
        };
        // The message the chip stands beside, as tall with it as without it (it is out of the flow).
        const slot = chip.closest("[data-team-chat-chip-slot]");
        const host = footer.parentElement;
        let heights = null;
        if (slot && host) {
          const withChip = host.getBoundingClientRect().height;
          slot.style.display = "none";
          const without = host.getBoundingClientRect().height;
          slot.style.display = "";
          heights = { withChip, without };
        }
        return { placement: chip.getAttribute("data-team-chat-chip"), chip: box(chip), footer: box(footer), heights };
      })(),
    };
  });
  const checks = [];
  const expect = (name, ok) => checks.push({ name, ok: Boolean(ok) });
  for (const words of WORDS[thread]) expect(`the words "${words}" are on screen`, facts.text.includes(words));
  // Folded in compact and hide, drawn in place in show or once opened.
  const cardsShown = mode === "show" || open;
  for (const words of CARD_WORDS) {
    if (thread === "steps") expect(`the card "${words}" is ${cardsShown ? "on screen" : "folded"}`, facts.text.includes(words) === cardsShown);
  }
  expect("no console error, page error or failed request", errors.length === 0);
  expect("the page does not scroll sideways", facts.scrollWidth <= VIEWS[view].viewport.width);
  if (mode !== "show") {
    expect("no row with a footer and nothing else", facts.footerOnlyRows === 0);
    if (thread === "steps") expect("one footer for the turn", facts.footers === 1);
    if (thread === "steps") expect(pr === 2 ? "one chip, no line in the flow" : "one line or marker, no chip", pr === 2 ? facts.chips === 1 && facts.lines === 0 : facts.lines === 1 && facts.chips === 0);
    if (thread === "solo") expect("no control for messages between agents", facts.chips + facts.lines === 0);
  }
  if (pr === 2 && mode !== "show" && thread === "steps") {
    const { placement, chip, footer, heights } = facts.chip ?? {};
    expect(`the chip is ${view === "page" ? "in the avatar gutter" : "inline in the footer row"}`, placement === (view === "page" ? "gutter" : "inline"));
    expect("the chip is size B: 28 px tall, about 40 px wide", chip && Math.abs(chip.h - 28) <= 1 && chip.w >= 30 && chip.w <= 46);
    expect("the chip is level with the footer", chip && footer && chip.y + chip.h / 2 >= footer.y && chip.y + chip.h / 2 <= footer.y + footer.h);
    if (view === "page") {
      expect("the chip is left of the footer, in the gutter column", chip && footer && chip.x + chip.w <= footer.x + 2);
      expect("the chip adds no height", heights && Math.abs(heights.withChip - heights.without) < 0.5);
    } else {
      expect("the chip is inside the footer row", chip && footer && chip.x >= footer.x && chip.x + chip.w <= footer.x + footer.w);
    }
  }
  const operatorShown = facts.names.includes("Sam");
  // PR 2: the operator's name is left out in compact and hide while nobody else takes part. PR 1 draws it as always.
  const namesLeftOut = pr === 2 && mode !== "show" && thread === "solo";
  expect(namesLeftOut ? "the operator's name is left out (nobody else takes part)" : "the operator's name shows", operatorShown === !namesLeftOut);
  // The chat's own agent's name over its replies, which the card draws as a link to its page.
  const agentShown = facts.nameButtons.some((item) => item.visible && item.text === "Mai");
  expect(namesLeftOut ? "the agent's name is left out (nobody else takes part)" : "the agent's name shows", agentShown === !namesLeftOut);
  await page.screenshot({ path: path.join(out, `${label}-${key}.png`) });
  const { text: _text, ...rest } = facts;
  result.cases[key] = { ...rest, errors, checks };
  for (const item of checks) if (!item.ok) result.failures.push(`${key}: ${item.name}`);
  await context.close();
}

for (const thread of ["steps", "solo"]) {
  for (const mode of ["show", "compact", "hide"]) {
    for (const view of ["page", "phone"]) await check(thread, mode, view, false);
  }
}
{
  for (const mode of ["compact", "hide"]) {
    for (const view of ["page", "phone"]) await check("steps", mode, view, true);
  }
}
await browser.close();
result.ok = result.failures.length === 0;
writeFileSync(path.join(out, `${label}-check.json`), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({ label, pr, ok: result.ok, failures: result.failures, cases: Object.keys(result.cases).length }, null, 2));
process.exit(result.ok ? 0 : 1);
