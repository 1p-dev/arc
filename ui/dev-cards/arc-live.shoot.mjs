/**
 * Shots of the live arc app (`runtime/assets/apps/arc-live/`, Pulse) over a sample arc (`arc-live-sample.js`), served
 * with the headers the runtime sends an app (the CSP of `runtime/src/apps/app-csp.ts`, read from that file), so a
 * script or style the policy refuses shows up here as an error. No gateway and no vite: the SDK is a fake over the
 * sample, shaped as `sdk.js` gives it. From `ui/`:
 *
 *   node dev-cards/arc-live.shoot.mjs /path/to/out
 *
 * It writes `arc-live-{page,panel,phone}-{light,dark}.png` (page, side panel and phone widths, the mock-up's three),
 * `arc-live-calm-light.png` (no question for the operator), `arc-live-soon-panel-light.png` (a page to come, chosen by
 * keyboard), `arc-live-drop-light.png` (a new entry dropping in) and `arc-live-long-panel.png` (a question, context and
 * fifty choices as long as an agent can write them), and prints what a person would notice: the layout taken, lanes and
 * marks drawn, the questions on Needs you, sideways scroll, anything on Needs you drawn past its card, whether the app's
 * own Inter drew the page, and every console error. Meant for a runner (RUN_ON_IMAGE=browser): never on the dev machine.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "../../runtime/assets/apps/arc-live");
const sampleFile = path.resolve(here, "arc-live-sample.js");
const out = path.resolve(process.argv[2] ?? "arc-live-shots");
mkdirSync(out, { recursive: true });

// The policy the runtime sends with every app response, from its one owner.
const cspSource = readFileSync(path.resolve(here, "../../runtime/src/apps/app-csp.ts"), "utf8");
const sandbox = /APP_DOCUMENT_SANDBOX = "([^"]+)"/.exec(cspSource)?.[1];
const directives = [...(/APP_DOCUMENT_DIRECTIVES = \[([\s\S]*?)\]/.exec(cspSource)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
if (!sandbox || directives.length < 5) throw new Error("could not read the app CSP from app-csp.ts");
const CSP = [sandbox, ...directives].join("; ");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2" };
const ORIGIN = "http://arc-live.test";

const SHOTS = [
  { name: "page", width: 1440, height: 900, full: true },
  { name: "panel", width: 420, height: 900, full: false },
  { name: "phone", width: 390, height: 844, full: false },
];

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function open({ width, height, theme, calm }) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`${width}/${theme}: ${String(error).slice(0, 300)}`));
  page.on("console", (message) => {
    if (message.type() === "error" || /Content Security Policy/.test(message.text())) errors.push(`${width}/${theme}: ${message.text().slice(0, 300)}`);
  });
  await page.route(`${ORIGIN}/**`, async (route) => {
    const name = new URL(route.request().url()).pathname.replace(/^\/+/, "") || "index.html";
    const file = path.join(appDir, path.basename(name));
    try {
      // As `appResponseHeaders` sends them: the sandboxed document is opaque, so its font loads are cross-origin.
      await route.fulfill({ status: 200, body: readFileSync(file), headers: { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream", "Content-Security-Policy": CSP, "Access-Control-Allow-Origin": "*" } });
    } catch {
      await route.fulfill({ status: 404, body: "" });
    }
  });
  await page.addInitScript({ path: sampleFile });
  await page.addInitScript(() => {
    window.__layouts = [];
    new MutationObserver((records) => {
      for (const r of records) if (r.attributeName === "data-layout") window.__layouts.push(`${r.target.dataset.layout}@${r.target.clientWidth}/${document.documentElement.clientWidth}/${document.readyState}`);
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-layout"] });
  });
  await page.addInitScript((opts) => {
    const data = window.__arcLiveSample(Date.now(), opts);
    const gw = window.__arcLiveFakeSdk(data);
    window.__arcLive = { data, gw };
    window.PlayerOne = Object.freeze({ instanceId: "shots", connect: () => Promise.resolve(gw) });
  }, { calm });
  await page.goto(`${ORIGIN}/index.html?chat=${encodeURIComponent("agent:main:main")}`, { waitUntil: "load" });
  await page.waitForSelector(".lane", { timeout: 20_000 });
  await page.evaluate(() => document.fonts.ready);
  await sleep(700);
  return { context, page };
}

async function facts(page, shot) {
  return page.evaluate((name) => ({
    shot: name,
    layout: document.getElementById("stage").dataset.layout,
    title: document.getElementById("arc-title").textContent,
    lanes: document.querySelectorAll(".lanes .lane").length,
    marks: document.querySelectorAll(".mk").length,
    threads: document.querySelectorAll(".th").length,
    needs: document.querySelectorAll(".ni").length,
    running: document.querySelectorAll(".rr").length,
    feed: document.querySelectorAll(".fe").length,
    // Every layout the page took since it loaded: more than one change means it flapped.
    layouts: window.__layouts.join(">"),
    sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    // The face the app ships, loaded from its own files: true only when the bundled Inter drew the page.
    inter: [...document.fonts].some((face) => face.family.replace(/"/g, "") === "Inter" && face.status === "loaded"),
    tab: document.querySelector('[role="tab"][aria-selected="true"]')?.id ?? null,
  }), shot);
}

for (const theme of ["light", "dark"]) {
  for (const shot of SHOTS) {
    const { context, page } = await open({ width: shot.width, height: shot.height, theme, calm: false });
    const file = `arc-live-${shot.name}-${theme}.png`;
    await page.screenshot({ path: path.join(out, file), fullPage: shot.full });
    if (!shot.full) await page.screenshot({ path: path.join(out, `arc-live-${shot.name}-${theme}-full.png`), fullPage: true });
    console.log(JSON.stringify(await facts(page, file)));
    await context.close();
  }
}

{
  const { context, page } = await open({ width: 1440, height: 900, theme: "light", calm: true });
  await page.screenshot({ path: path.join(out, "arc-live-calm-light.png"), fullPage: true });
  console.log(JSON.stringify(await facts(page, "arc-live-calm-light.png")));
  await context.close();
}

{
  // A page to come: its tab chosen by keyboard, at the side panel's width.
  const { context, page } = await open({ width: 420, height: 900, theme: "light", calm: false });
  await page.focus("#tab-now");
  for (let i = 0; i < 4; i += 1) await page.keyboard.press("ArrowRight");
  await sleep(200);
  await page.screenshot({ path: path.join(out, "arc-live-soon-panel-light.png"), fullPage: false });
  console.log(JSON.stringify(await facts(page, "arc-live-soon-panel-light.png")));
  await context.close();
}

{
  // A new entry arrives: the arc changes, the app reads again, and the entry drops into its lane.
  const { context, page } = await open({ width: 1440, height: 900, theme: "light", calm: false });
  await page.evaluate(() => {
    const { data, gw } = window.__arcLive;
    const top = data.entries[0];
    data.entries.unshift({ ...top, id: 999, at: Date.now(), status: "completed", note: "Mockup B is open: the living map", sessionKey: "agent:main:designer", who: "Design worker", divisions: ["ui-0f868447db37"], taskId: "mock-b", runtime: false });
    gw.emit("arc.changed", { what: "journal", rootKey: "agent:main:main", sessionKey: "agent:main:designer", divisionIds: [], entry: {}, ts: Date.now() });
  });
  await sleep(560);
  const dropped = await page.evaluate(() => document.querySelectorAll(".mk.new").length);
  await page.screenshot({ path: path.join(out, "arc-live-drop-light.png"), fullPage: false });
  console.log(JSON.stringify({ shot: "arc-live-drop-light.png", dropped }));
  await context.close();
}

{
  // A question as long as an agent can make it: it must wrap inside the card, never past it.
  const { context, page } = await open({ width: 420, height: 900, theme: "light", calm: false });
  await page.evaluate(() => {
    const { data, gw } = window.__arcLive;
    const long = "W".repeat(300);
    data.needs.items.push({ ...data.needs.items[0], id: "req-long", question: `${long} <b>bold</b>`, context: long, options: Array.from({ length: 50 }, (_, i) => `Choice ${i + 1} ${long.slice(0, 60)}`), since: Date.now() - 60_000 });
    gw.emit("arc.changed", { what: "session", sessionKey: "agent:main:ui", reason: "question" });
  });
  await sleep(1000);
  const past = await page.evaluate(() => {
    const card = document.querySelector(".nd-card").getBoundingClientRect();
    return [...document.querySelectorAll(".nd-card .ni *")].filter((el) => el.getBoundingClientRect().right > card.right + 0.5).length;
  });
  await page.screenshot({ path: path.join(out, "arc-live-long-panel.png"), fullPage: true });
  console.log(JSON.stringify({ ...(await facts(page, "arc-live-long-panel.png")), pastTheCard: past }));
  await context.close();
}

await browser.close();
console.log(errors.length ? `ERRORS (${errors.length}):\n${errors.join("\n")}` : "no console errors");
