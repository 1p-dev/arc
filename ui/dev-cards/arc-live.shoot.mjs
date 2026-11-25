/**
 * Shots of the live arc app (`runtime/assets/apps/arc-live/`, Pulse) over a sample arc (`arc-live-sample.js`), served
 * with the headers the runtime sends an app (the CSP of `runtime/src/apps/app-csp.ts`, read from that file), so a
 * script or style the policy refuses shows up here as an error. No gateway and no vite: the SDK is a fake over the
 * sample, shaped as `sdk.js` gives it. From `ui/`:
 *
 *   node dev-cards/arc-live.shoot.mjs /path/to/out
 *
 * It writes `arc-live-{page,panel,phone}-{light,dark}.png` (page, side panel and phone widths, the mock-up's three),
 * `arc-live-calm-light.png` (no question for the operator), `arc-live-drop-light.png` (a new entry dropping in) and
 * `arc-live-long-panel.png` (a question, context and fifty choices as long as an agent can write them) and
 * `arc-live-sent-panel.png` (a message and an answer sent under the app's sandbox, which allows no forms), and prints what
 * a person would notice: the layout taken, lanes and marks drawn, the questions on Needs you, sideways scroll, anything
 * on Needs you drawn past its card, and every console error. Meant for a runner (RUN_ON_IMAGE=browser): never on the dev
 * machine. `SAMPLE`, `CLOCK`, `SHOT_TZ` and `AVATARS_FROM` are described where they are read.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
// `APP_DIR=<folder>` shoots another copy of the app (an older one, to show what a change fixed).
const appDir = process.env.APP_DIR ? path.resolve(process.env.APP_DIR) : path.resolve(here, "../../runtime/assets/apps/arc-live");
// `SAMPLE=<file>` shoots over another sample with the same globals (a real arc's journal, kept out of the repo).
const sampleFile = process.env.SAMPLE ? path.resolve(process.env.SAMPLE) : path.resolve(here, "arc-live-sample.js");
// Times read as the person reads them: Frank is in Malta (`SHOT_TZ` to change it). `CLOCK=<ISO time>` stands the page's
// clock there, so a real arc's sample shows its own times rather than ones moved to the moment of the shot.
const timezoneId = process.env.SHOT_TZ ?? "Europe/Malta";
const clock = process.env.CLOCK ? new Date(process.env.CLOCK) : null;
// `AVATARS_FROM=<origin>` answers /__avatars__/ from a live gateway (it needs no sign-in); without it the faces fall back
// to their initials, as they do when a picture cannot load.
const avatarsFrom = process.env.AVATARS_FROM ?? "";
const out = path.resolve(process.argv[2] ?? "arc-live-shots");
mkdirSync(out, { recursive: true });

// The policy the runtime sends with every app response, from its one owner.
const cspSource = readFileSync(path.resolve(here, "../../runtime/src/apps/app-csp.ts"), "utf8");
const sandbox = /APP_DOCUMENT_SANDBOX = "([^"]+)"/.exec(cspSource)?.[1];
const directives = [...(/APP_DOCUMENT_DIRECTIVES = \[([\s\S]*?)\]/.exec(cspSource)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
if (!sandbox || directives.length < 5) throw new Error("could not read the app CSP from app-csp.ts");
const CSP = [sandbox, ...directives].join("; ");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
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
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, deviceScaleFactor: 1, timezoneId });
  const page = await context.newPage();
  if (clock) await page.clock.setFixedTime(clock);
  page.on("pageerror", (error) => errors.push(`${width}/${theme}: ${String(error).slice(0, 300)}`));
  page.on("console", (message) => {
    if (message.type() === "error" || /Content Security Policy/.test(message.text())) errors.push(`${width}/${theme}: ${message.text().slice(0, 300)}`);
  });
  await page.route(`${ORIGIN}/**`, async (route) => {
    const name = new URL(route.request().url()).pathname.replace(/^\/+/, "") || "index.html";
    if (name.startsWith("__avatars__/")) {
      if (!avatarsFrom) return route.fulfill({ status: 404, body: "" });
      try {
        const res = await route.fetch({ url: `${avatarsFrom}/${name}` });
        return route.fulfill({ response: res });
      } catch {
        return route.fulfill({ status: 404, body: "" });
      }
    }
    const file = path.join(appDir, path.basename(name));
    try {
      await route.fulfill({ status: 200, body: readFileSync(file), headers: { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream", "Content-Security-Policy": CSP } });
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
    // What the page sends (an answer, a message), kept for the send check and answered as the gateway does.
    const sent = [];
    const read = gw.request.bind(gw);
    gw.request = (method, params) => {
      if (method === "chat.send" || method === "operator.respondToRequest") {
        sent.push([method, params]);
        return Promise.resolve({ ok: true, payload: { ok: true } });
      }
      return read(method, params);
    };
    window.__arcLive = { data, gw, sent };
    window.PlayerOne = Object.freeze({ instanceId: "shots", connect: () => Promise.resolve(gw) });
  }, { calm });
  await page.goto(`${ORIGIN}/index.html?chat=${encodeURIComponent("agent:main:main")}`, { waitUntil: "load" });
  await page.waitForSelector(".lane", { timeout: 20_000 });
  await sleep(700);
  return { context, page };
}

/** Shots that scrolled sideways: a page that is wider than its window is a failed shot, as a console error is. */
const sideways = [];

async function facts(page, shot) {
  const found = await page.evaluate((name) => ({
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
    // What reaches past the window's right edge, so a sideways shot says where to look.
    past: (document.documentElement.scrollWidth > document.documentElement.clientWidth ? [...document.querySelectorAll("body *")] : [])
      .filter((el) => el.getBoundingClientRect().right > document.documentElement.clientWidth + 1 && el.getClientRects().length)
      .slice(0, 4)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(" ").join(".")}`),
  }), shot);
  if (found.sideways) sideways.push(shot);
  return found;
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

/*
 * Sending, as the person does, under the app's own sandbox (the CSP above, as the runtime sends it: no allow-forms,
 * form-action closed), at the side panel's width. A form here is blocked before its handler runs, as it was for Frank
 * on 25 Nov 2026 at 14:00, so both Sends must reach the gateway from script: the message's button, and Enter in a
 * question's box.
 */
{
  const { context, page } = await open({ width: 420, height: 900, theme: "light", calm: false });
  await page.fill(".msg-card .ans-input", "Hold the launch until the logo is picked.");
  await page.click(".msg-card .ans-other button");
  const plain = page.locator(".nd-card .ni:not(.urgent) .ans-input").first();
  await plain.fill("Friday");
  await plain.press("Enter");
  await sleep(1200);
  const facts = await page.evaluate(() => ({
    forms: document.querySelectorAll("form").length,
    sent: window.__arcLive.sent.map(([method]) => method),
    status: [...document.querySelectorAll(".msg-card .how, .nd-card .how.done")].map((n) => n.textContent),
  }));
  await page.screenshot({ path: path.join(out, "arc-live-sent-panel.png"), fullPage: false });
  const ok = facts.forms === 0 && facts.sent.includes("chat.send") && facts.sent.includes("operator.respondToRequest");
  console.log(JSON.stringify({ shot: "arc-live-sent-panel.png", ...facts, ok }));
  if (!ok) errors.push(`sending: ${JSON.stringify(facts)}`);
  await context.close();
}

await browser.close();
console.log(errors.length ? `ERRORS (${errors.length}):\n${errors.join("\n")}` : "no console errors");
console.log(sideways.length ? `SIDEWAYS: ${sideways.join(", ")}` : "nothing scrolls sideways");
if (errors.length || sideways.length) process.exitCode = 1;
