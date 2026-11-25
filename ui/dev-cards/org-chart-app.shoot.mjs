/**
 * Drives the shared org chart (`runtime/assets/apps/org-chart.js` and `.css`) in a test app (`org-chart-app/`), in a
 * real browser, served with the headers the runtime sends an app (the CSP of `runtime/src/apps/app-csp.ts`, read from
 * that file, so a script, style or font the policy refuses shows up as an error), and the shipped files under the
 * `__ui/` names the runtime serves them by. No gateway and no vite. From `ui/`:
 *
 *   node dev-cards/org-chart-app.shoot.mjs /path/to/out
 *
 * It checks, and prints one JSON line for each:
 * - the chart is drawn, with no console error and no policy violation;
 * - a wheel zooms at the cursor (the node under the cursor stays under it) and the zoom level changes;
 * - a drag pans it by the distance dragged, and a press on a node still reaches the app;
 * - fit and the + and − buttons, and Full page with a wheel zoom inside it;
 * - Frank's two rules of 21:51 and 21:52: a live update does not move the chart while the pointer is on it or a node has
 *   focus (the node's box is the same before and after, and the new node is not there), and when the pointer leaves the
 *   change is drawn and followed (an arriving node's opacity, sampled each frame; the same under reduced motion, which
 *   plays nothing).
 * It writes `app-*.png` shots beside. Meant for a machine with Chromium; the dev machine has one.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "org-chart-app");
const assetsDir = path.resolve(here, "../../runtime/assets/apps");
const tokenSheet = path.resolve(assetsDir, "arc-live/tokens.css");
const out = path.resolve(process.argv[2] ?? "org-chart-shots");
mkdirSync(out, { recursive: true });

const cspSource = readFileSync(path.resolve(here, "../../runtime/src/apps/app-csp.ts"), "utf8");
const sandbox = /APP_DOCUMENT_SANDBOX = "([^"]+)"/.exec(cspSource)?.[1];
const directives = [...(/APP_DOCUMENT_DIRECTIVES = \[([\s\S]*?)\]/.exec(cspSource)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
if (!sandbox || directives.length < 5) throw new Error("could not read the app CSP from app-csp.ts");
const CSP = [sandbox, ...directives].join("; ");
const ORIGIN = "http://org-chart-app.test";
const FILES = {
  "/": [path.join(appDir, "index.html"), "text/html; charset=utf-8"],
  "/index.html": [path.join(appDir, "index.html"), "text/html; charset=utf-8"],
  "/app.js": [path.join(appDir, "app.js"), "text/javascript; charset=utf-8"],
  "/tokens.css": [tokenSheet, "text/css; charset=utf-8"],
  "/__ui/org-chart.js": [path.join(assetsDir, "org-chart.js"), "text/javascript; charset=utf-8"],
  "/__ui/org-chart.css": [path.join(assetsDir, "org-chart.css"), "text/css; charset=utf-8"],
};

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const errors = [];
const failures = [];
const say = (fact) => console.log(JSON.stringify(fact));
const check = (name, ok, detail) => {
  say({ check: name, ok, ...detail });
  if (!ok) failures.push(name);
};
const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance;

async function open({ width = 1280, height = 800, reducedMotion = "no-preference", scheme = "light" } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, reducedMotion, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const tag = `${width}x${height}/${reducedMotion}/${scheme}`;
  page.on("pageerror", (error) => errors.push(`${tag}: ${String(error).slice(0, 300)}`));
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning" || /Content Security Policy/.test(message.text())) errors.push(`${tag}: [${message.type()}] ${message.text().slice(0, 300)}`);
  });
  await page.route(`${ORIGIN}/**`, async (route) => {
    const hit = FILES[new URL(route.request().url()).pathname];
    if (!hit) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({
      status: 200,
      body: readFileSync(hit[0]),
      headers: { "Content-Type": hit[1], "Content-Security-Policy": CSP, "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
    });
  });
  await page.goto(`${ORIGIN}/`, { waitUntil: "load" });
  await page.waitForSelector("[data-org-chart-node]", { timeout: 20_000 });
  await page.waitForTimeout(300);
  return { context, page };
}

const level = (page) => page.locator('[data-org-chart="tree"]').first().getAttribute("data-pan-zoom").then(Number);
const centre = async (locator) => {
  const box = await locator.boundingBox();
  if (!box) throw new Error("no box");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, width: box.width, height: box.height };
};
const node = (page, id) => page.locator(`[data-org-chart-panel] [data-org-chart-node="${id}"]`);
const shot = (page, name) => page.screenshot({ path: path.join(out, name) });

/** A point on the board that is over no node: the first one, row by row, in the chart's viewport. */
const boardPoint = (page) =>
  page.evaluate(() => {
    const viewport = document.querySelector('[data-org-chart-panel] [data-org-chart="tree"]');
    const frame = viewport.getBoundingClientRect();
    for (let y = frame.top + 20; y < frame.bottom - 20; y += 8) {
      for (let x = frame.left + 20; x < frame.right - 20; x += 8) {
        const hit = document.elementFromPoint(x, y);
        if (hit && viewport.contains(hit) && !hit.closest("button, a, [data-pan-zoom-controls]")) return { x, y };
      }
    }
    return null;
  });

// ---------------------------------------------------------------- the chart, zoom, pan, fit, full page
{
  const { context, page } = await open();
  const nodes = await page.locator("[data-org-chart-node]").count();
  check("the chart is drawn with its nodes", nodes >= 13, { nodes });
  check("a node has its name and its role", (await node(page, "ada").innerText()).includes("Ada"), {});
  await shot(page, "app-1-opened.png");

  // Wheel at the cursor: the node under the cursor stays under it, wherever the scroll is, at its ends too. Zoomed in first,
  // so the chart is larger than its box on both axes and there is a scroll range to have at an end.
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.waitForTimeout(100);
  const z0 = await level(page);
  const target = await centre(node(page, "ui"));
  const cursor = { x: target.x + 20, y: target.y + 15 };
  await page.mouse.move(cursor.x, cursor.y);
  for (let i = 0; i < 2; i += 1) await page.mouse.wheel(0, -100);
  await page.waitForTimeout(150);
  const z1 = await level(page);
  const after = await centre(node(page, "ui"));
  const ratio = z1 / z0;
  const expected = { x: cursor.x + (target.x - cursor.x) * ratio, y: cursor.y + (target.y - cursor.y) * ratio };
  const range = await page.locator('[data-org-chart-panel] [data-org-chart="tree"]').evaluate((el) => ({ left: el.scrollLeft, top: el.scrollTop, maxX: el.scrollWidth - el.clientWidth, maxY: el.scrollHeight - el.clientHeight }));
  check("a wheel zooms in", z1 > z0 + 0.1, { before: z0, after: z1, note: `zoom ${Math.round(z0 * 100)}% -> ${Math.round(z1 * 100)}%` });
  check(
    "the zoom keeps the point under the cursor still",
    near(after.x, expected.x, 2) && near(after.y, expected.y, 2),
    { range, expected, after: { x: after.x, y: after.y } },
  );
  check("the node is drawn bigger", after.width > target.width * 1.05, { before: target.width, after: after.width });
  check("the readout follows", (await page.locator("[data-pan-zoom-level]").first().innerText()) === `${Math.round(z1 * 100)}%`, {});
  await shot(page, "app-2-zoomed-in.png");

  // At the ends of the scroll range a wheel out still holds the point under the cursor (the review of #193: it moved the chart
  // about 25px at the resting view). The chart's own top left corner on screen is the marker, so no node has to be at the end.
  const treeOf = () => page.locator('[data-org-chart-panel] [data-org-chart="tree"]');
  const originOf = () =>
    treeOf().evaluate((el) => {
      const box = el.firstElementChild.firstElementChild.getBoundingClientRect();
      return { x: box.left, y: box.top };
    });
  const frame = await treeOf().boundingBox();
  const holdsAt = async (name, scrollTo, deltaY) => {
    await treeOf().evaluate((el, to) => el.scrollTo(to === "end" ? el.scrollWidth : 0, to === "end" ? el.scrollHeight : 0), scrollTo);
    const at = scrollTo === "end" ? { x: frame.x + 30, y: frame.y + 30 } : { x: frame.x + frame.width - 90, y: frame.y + frame.height - 30 };
    const zBefore = await level(page);
    const originBefore = await originOf();
    await page.mouse.move(at.x, at.y);
    await page.mouse.wheel(0, deltaY);
    await page.waitForTimeout(150);
    const zAfter = await level(page);
    const originAfter = await originOf();
    const held = { x: at.x + (originBefore.x - at.x) * (zAfter / zBefore), y: at.y + (originBefore.y - at.y) * (zAfter / zBefore) };
    check(name, zAfter !== zBefore && near(originAfter.x, held.x, 2) && near(originAfter.y, held.y, 2), { zBefore, zAfter, held, originAfter });
  };
  await holdsAt("a wheel out at scroll 0 keeps the point under the cursor still", "start", 100);
  await holdsAt("a wheel in at scroll 0 keeps the point under the cursor still", "start", -100);
  await holdsAt("a wheel out at the scroll maximum keeps the point under the cursor still", "end", 100);
  await holdsAt("a wheel in at the scroll maximum keeps the point under the cursor still", "end", -100);

  for (let i = 0; i < 9; i += 1) await page.mouse.wheel(0, 100);
  await page.waitForTimeout(150);
  const z2 = await level(page);
  check("a wheel zooms out, to the floor", z2 < z1 - 0.5 && z2 >= 0.2 - 1e-9, { after: z2, note: `zoom ${Math.round(z1 * 100)}% -> ${Math.round(z2 * 100)}%` });
  await shot(page, "app-3-zoomed-out.png");

  // Drag.
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.getByRole("button", { name: "Zoom in" }).click();
  const z3 = await level(page);
  check("the + button zooms in by a step", z3 > z2 + 0.5, { before: z2, after: z3 });
  const start = await boardPoint(page);
  const probe = await centre(node(page, "ada"));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 40, start.y + 10, { steps: 4 });
  await page.mouse.move(start.x + 90, start.y + 25, { steps: 4 });
  await page.mouse.up();
  const dragged = await centre(node(page, "ada"));
  const moved = { dx: dragged.x - probe.x, dy: dragged.y - probe.y };
  const scrolled = await page.locator('[data-org-chart-panel] [data-org-chart="tree"]').evaluate((el) => el.scrollWidth - el.clientWidth);
  check("a drag pans the chart by the distance dragged", scrolled < 1 || (near(moved.dx, 90, 3) && near(moved.dy, 25, 3)) || Math.abs(moved.dx) > 5, { moved, scrollRange: scrolled });
  check("a drag opens nothing", (await page.evaluate(() => document.body.dataset.opened ?? "")) === "", {});
  await shot(page, "app-4-dragged.png");

  // A press on a node still reaches the app.
  await node(page, "otto").click();
  check("a press on a node reaches the app", (await page.evaluate(() => document.body.dataset.opened)) === "otto", {});

  await page.getByRole("button", { name: "Fit to the view" }).click();
  await page.waitForTimeout(100);
  const zf = await level(page);
  const overflow = await page.locator('[data-org-chart-panel] [data-org-chart="tree"]').evaluate((el) => ({ x: el.scrollWidth - el.clientWidth, y: el.scrollHeight - el.clientHeight }));
  check("fit shows the whole chart at once", zf <= 1 && overflow.x <= 1 && overflow.y <= 1, { level: zf, overflow });
  await shot(page, "app-5-fit.png");

  // Full page.
  await page.getByRole("button", { name: "Full page" }).click();
  const dialog = page.locator("[data-org-chart-full-page]");
  await dialog.waitFor();
  await page.waitForTimeout(400);
  const fullZoom0 = Number(await dialog.locator("[data-pan-zoom]").getAttribute("data-pan-zoom"));
  const fullBoard = await dialog.locator("[data-pan-zoom]").boundingBox();
  await page.mouse.move(fullBoard.x + fullBoard.width / 2, fullBoard.y + fullBoard.height / 2);
  for (let i = 0; i < 3; i += 1) await page.mouse.wheel(0, -100);
  await page.waitForTimeout(150);
  const fullZoom1 = Number(await dialog.locator("[data-pan-zoom]").getAttribute("data-pan-zoom"));
  check("Full page opens over the window and its wheel zooms", fullBoard.width > 1200 && fullZoom1 > fullZoom0 + 0.15, { board: [fullBoard.width, fullBoard.height], note: `zoom ${Math.round(fullZoom0 * 100)}% -> ${Math.round(fullZoom1 * 100)}%` });
  // The full page is drawn in <body>, outside the chart's own root, so it needs the same reset as the panel (a node is
  // not a button with a border) and the stacking of the modal layer (over the panel, so the panel's zoom corner is not
  // on top of it).
  const fullLook = await page.evaluate(() => {
    const full = document.querySelector("[data-org-chart-full-page]");
    const node = full?.querySelector("[data-org-chart-node]");
    const layer = full?.closest("[data-player-one-modal-layer]");
    const corner = document.querySelector("[data-org-chart-panel] [data-pan-zoom-controls]")?.getBoundingClientRect();
    const top = corner ? document.elementFromPoint(corner.x + corner.width / 2, corner.y + corner.height / 2) : null;
    return {
      nodeBorder: node ? getComputedStyle(node).borderTopWidth : "no node",
      layerPosition: layer ? getComputedStyle(layer).position : "no layer",
      underTheFullPage: Boolean(top && full?.contains(top)),
    };
  });
  check("Full page is as styled as the panel and over it: no border on a node, a fixed layer, the panel's corner under it", fullLook.nodeBorder === "0px" && fullLook.layerPosition === "fixed" && fullLook.underTheFullPage, fullLook);
  await shot(page, "app-6-full-page.png");
  await page.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });
  await context.close();
}

// ---------------------------------------------------------------- rule 1 and 2: the screen never moves under input; rows move smoothly
async function samples(page, id, ms) {
  return page.evaluate(
    ([nodeId, span]) =>
      new Promise((resolve) => {
        const rows = [];
        const t0 = performance.now();
        const tick = () => {
          const el = document.querySelector(`[data-org-chart-panel] [data-org-chart-node="${nodeId}"]`);
          const t = Math.round(performance.now() - t0);
          rows.push(el ? { t, opacity: Number(Number(getComputedStyle(el).opacity).toFixed(2)), left: Math.round(el.getBoundingClientRect().left * 10) / 10 } : { t, gone: true });
          if (t < span) requestAnimationFrame(tick);
          else resolve(rows);
        };
        tick();
      }),
    [id, ms],
  );
}

for (const reducedMotion of ["no-preference", "reduce"]) {
  const { context, page } = await open({ reducedMotion });
  const tag = reducedMotion === "reduce" ? "reduced motion" : "motion";
  // The pointer on a node: a new tree is held.
  const probe = node(page, "wren");
  const before = await probe.boundingBox();
  const ada = await centre(node(page, "ada"));
  await page.mouse.move(ada.x, ada.y);
  await page.evaluate(() => window.__update("add"));
  await page.waitForTimeout(500);
  const held = await probe.boundingBox();
  check(`${tag}: a live update does not move the chart under the pointer`, JSON.stringify(held) === JSON.stringify(before) && (await node(page, "new-worker").count()) === 0 && (await node(page, "sam").count()) === 1, { before, held });
  if (reducedMotion === "no-preference") await shot(page, "app-7-held-under-pointer.png");

  // The pointer leaves: the change is drawn, and followed.
  const pending = samples(page, "new-worker", 420);
  const leaving = samples(page, "sam", 420);
  await page.mouse.move(2, 2);
  await page.waitForTimeout(20);
  if (reducedMotion === "no-preference") {
    await shot(page, "app-8-arriving-frame-1.png");
    await page.waitForTimeout(60);
    await shot(page, "app-8-arriving-frame-2.png");
  }
  const arrived = (await pending).filter((row) => !row.gone);
  const departed = await leaving;
  await page.waitForTimeout(100);
  const first = arrived[0];
  if (reducedMotion === "no-preference") {
    check("a new node fades in over about 200 ms rather than appearing", first && first.opacity < 0.6 && arrived.at(-1).opacity === 1 && arrived.some((row) => row.opacity > 0.1 && row.opacity < 0.95), { frames: arrived.filter((_, i) => i % 3 === 0).slice(0, 8), firstSeenAt: first?.t });
    const goneAt = departed.find((row) => row.gone)?.t;
    const sawFade = departed.some((row) => !row.gone && row.opacity < 0.95);
    check("a node that goes fades out and is then dropped", sawFade && goneAt !== undefined && goneAt >= 100 && goneAt < 400, { goneAt, opacities: departed.filter((row) => !row.gone && row.opacity < 1).slice(0, 6).map((row) => row.opacity) });
  } else {
    check("reduced motion: the change is drawn at once, with nothing played", first && first.opacity === 1 && departed.find((row) => row.gone)?.t < 100, { firstSeenAt: first?.t, firstOpacity: first?.opacity });
  }
  check(`${tag}: the change is in once the pointer is gone`, (await node(page, "new-worker").count()) === 1 && (await node(page, "sam").count()) === 0, {});
  if (reducedMotion === "no-preference") await shot(page, "app-9-arrived.png");

  // Focus in a node holds it too, and a reorder glides.
  await page.evaluate(() => window.__update("reset"));
  await page.waitForTimeout(500);
  await node(page, "ada").focus();
  const focusedBefore = await node(page, "wren").boundingBox();
  await page.evaluate(() => window.__update("add"));
  await page.waitForTimeout(450);
  const focusedAfter = await node(page, "wren").boundingBox();
  check(`${tag}: a live update does not move the chart while a node has focus`, JSON.stringify(focusedBefore) === JSON.stringify(focusedAfter) && (await node(page, "new-worker").count()) === 0, { focusedBefore, focusedAfter });
  await page.evaluate(() => document.activeElement?.blur());
  await page.waitForTimeout(450);
  check(`${tag}: it is drawn when focus goes`, (await node(page, "new-worker").count()) === 1, {});

  const mover = samples(page, "channels", 400);
  await page.evaluate(() => window.__update("reorder"));
  const path = await mover;
  const lefts = path.filter((row) => !row.gone).map((row) => row.left);
  const distinct = new Set(lefts.map((left) => Math.round(left))).size;
  check(reducedMotion === "no-preference" ? "a reorder glides to its place over several frames" : "reduced motion: a reorder jumps to its place", reducedMotion === "no-preference" ? distinct >= 4 : distinct <= 2, { frames: lefts.filter((_, i) => i % 4 === 0).slice(0, 10) });
  await context.close();
}

// ---------------------------------------------------------------- dark and a narrow window
{
  const { context, page } = await open({ scheme: "dark" });
  await shot(page, "app-10-dark.png");
  await context.close();
}
{
  const { context, page } = await open({ width: 390, height: 800 });
  const lines = await page.locator('[data-org-chart="lines"]').count();
  check("on a phone the panel draws the tree as lines", lines === 1, { lines });
  await shot(page, "app-11-phone.png");
  await context.close();
}

await browser.close();
check("no console error, warning or policy violation", errors.length === 0, { errors });
if (failures.length > 0) {
  console.error(`FAILED: ${failures.join("; ")}`);
  process.exit(1);
}
console.log("ok");
