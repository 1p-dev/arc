/**
 * Shots of the bell with questions an agent asked the operator (`operator.ask`), over the shell galleries' stand-in
 * gateway (`questions=1|2`, gallery-shell-gateway.ts): the desktop's popover (gallery-shell.html, the bell pressed) in
 * light and dark, and the phone's sheet (gallery-shell-phone.html, `bell=open`). Each question shows the line its
 * asker added under it, its recommendation and what happens with no answer, then the choices and the reply box.
 * `questions=2` adds a question built to break a row: markup in its text and a very long unbroken word. `questions=3`
 * adds one written as a good card is (A-1126-29: Frank's "no formatting, links dont work"): a bold recommendation,
 * a short list, a bare GitHub address and the no-answer line, each a paragraph of its own.
 *
 * Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3441 --strictPort --host 127.0.0.1`),
 * then, on a runner (RUN_ON_IMAGE=browser), never on the dev machine:
 *
 *   node dev-cards/gallery-shell-bell-question.shoot.mjs http://127.0.0.1:3441 <out-dir>
 *
 * Each shot prints what a person would notice: the context lines found, the choices, any element drawn as markup, and
 * whether the panel scrolls sideways. Exits 1 when a context line is missing or markup got through.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { phone } from "../e2e/phones.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const [base, out] = process.argv.slice(2);
if (!base || !out) throw new Error("usage: gallery-shell-bell-question.shoot.mjs <base-url> <out-dir>");
mkdirSync(out, { recursive: true });

/**
 * `BELL_PAYLOAD_FILE=<file>`: a JSON list of requests as `operator.listRequests` answers them, read from a real gateway.
 * The bell then shows exactly those (desktop and phone), for a shot of a real card; the file stays on the machine.
 */
const PAYLOAD = process.env.BELL_PAYLOAD_FILE ? JSON.parse(readFileSync(process.env.BELL_PAYLOAD_FILE, "utf8")) : null;

const SHOTS = PAYLOAD
  ? [
      { name: "desktop-payload", gallery: "gallery-shell.html", query: "questions=1", viewport: { width: 1280, height: 860 }, press: true },
      { name: "phone-payload", gallery: "gallery-shell-phone.html", query: "thread=new&questions=1&bell=open", phone: phone("iphone-14-pro-max") },
    ]
  : [
  { name: "desktop-light", gallery: "gallery-shell.html", query: "questions=1", viewport: { width: 1280, height: 860 }, press: true },
  { name: "desktop-dark", gallery: "gallery-shell.html", query: "questions=1&theme=dark", viewport: { width: 1280, height: 860 }, press: true },
  { name: "desktop-hostile", gallery: "gallery-shell.html", query: "questions=2", viewport: { width: 1280, height: 860 }, press: true },
  { name: "desktop-formatted", gallery: "gallery-shell.html", query: "questions=3", viewport: { width: 1280, height: 860 }, press: true },
  { name: "phone-formatted", gallery: "gallery-shell-phone.html", query: "thread=new&questions=3&bell=open", phone: phone("iphone-14-pro-max") },
  { name: "phone-sheet", gallery: "gallery-shell-phone.html", query: "thread=new&questions=1&bell=open", phone: phone("iphone-14-pro-max") },
    ];

const browser = await chromium.launch();
let failed = false;
const errors = [];

for (const shot of SHOTS) {
  const context = await browser.newContext(
    shot.phone
      ? { viewport: { width: shot.phone.width, height: shot.phone.height }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }
      : { viewport: shot.viewport, deviceScaleFactor: 1 },
  );
  if (PAYLOAD) await context.addInitScript((questions) => Object.assign(window, { __galleryBellQuestions: questions }), PAYLOAD);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`${shot.name}: ${error.message}`));
  page.on("console", (message) => message.type() === "error" && errors.push(`${shot.name}: console ${message.text()}`));
  try {
    await page.goto(`${base}/dev-cards/${shot.gallery}?${shot.query}`, { waitUntil: "load", timeout: 60_000 });
    await page.waitForSelector(shot.phone ? "[data-shell-bell]" : "[data-shell-corner-root]", { timeout: 30_000 });
    if (shot.press) {
      if (shot.phone) await page.click("[data-shell-bell]");
      else await page.evaluate(async () => (await import("/src/lib/inbox/inbox-open.ts")).openInbox());
    }
    await page.waitForSelector('[data-testid="operator-request-context"]', { timeout: 15_000 });
    await page.waitForTimeout(900);
    const facts = await page.evaluate(() => {
      const lines = [...document.querySelectorAll('[data-testid="operator-request-context"]')];
      const panel = lines[0]?.closest('[role="dialog"], [data-radix-popper-content-wrapper], [data-bell-sheet-status]')?.parentElement ?? document.body;
      return {
        contexts: lines.map((line) => line.textContent),
        questions: lines.map((line) => line.previousElementSibling?.textContent ?? null),
        choices: [...document.querySelectorAll('[role="group"][aria-label="Choices"] button')].map((button) => button.textContent),
        // The question card's own formatting (question-text.ts) draws only these; any other element in a context line
        // is markup from the asker's words that got through.
        markup: lines.reduce((sum, line) => sum + [...line.querySelectorAll("*")].filter((el) => !["P", "UL", "OL", "LI", "STRONG", "EM", "CODE", "A", "BR"].includes(el.tagName)).length, 0),
        drawn: lines.map((line) => [...line.querySelectorAll("strong, li, a")].map((el) => el.tagName.toLowerCase()).join(" ")),
        // A link opens in a new tab that cannot reach back to Arc.
        unsafeLinks: lines.reduce((sum, line) => sum + [...line.querySelectorAll("a")].filter((a) => a.target !== "_blank" || a.rel !== "noopener noreferrer" || !a.href.startsWith("https:")).length, 0),
        sideways: panel.scrollWidth > panel.clientWidth + 1,
      };
    });
    await page.screenshot({ path: path.join(out, `bell-question-${shot.name}.png`) });
    console.log(`SHOT bell-question-${shot.name}  ${JSON.stringify(facts)}`);
    if (facts.contexts.length === 0 || facts.markup > 0 || facts.unsafeLinks > 0) failed = true;
  } catch (error) {
    failed = true;
    console.log(`FAILED ${shot.name}: ${error.message.split("\n")[0]}`);
  } finally {
    await context.close();
  }
}

await browser.close();
console.log(errors.length ? `errors:\n${errors.join("\n")}` : "no console errors");
process.exit(failed ? 1 : 0);
