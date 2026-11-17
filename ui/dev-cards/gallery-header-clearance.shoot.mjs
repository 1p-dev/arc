/**
 * Probe and shots for the header-clearance gallery (gallery-header-clearance.tsx): the app's real pages under the
 * floating status corner, which away from chat is the search button and the bell.
 *
 *   probe  every page's first header row at tablet and desktop widths: every visible interactive element and every run
 *          of text the page draws that overlaps a corner button is printed as one `HIT` line, and each route ends with
 *          one `PROBE <route> <width> hits=<n>` line. Zero hits everywhere is the pass.
 *   shots  the named routes at desktop (1280x800), tablet (820x1000) and phone (390x844), light and dark, as PNGs.
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. From `ui/`:
 *
 *   VITE_NO_HTTPS=1 npx vite --port 3472 --strictPort --host 127.0.0.1 &
 *   node dev-cards/gallery-header-clearance.shoot.mjs http://127.0.0.1:3472 <out-dir> probe
 *   node dev-cards/gallery-header-clearance.shoot.mjs http://127.0.0.1:3472 <out-dir> shots /trash?scope=all,/agents
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3472";
const out = path.resolve(process.argv[3] ?? "shots");
const mode = process.argv[4] ?? "probe";
const routesArg = process.argv[5] ?? "";
mkdirSync(out, { recursive: true });

const PROBE_ROUTES = [
  "/trash?scope=all",
  "/agents",
  "/agents/all",
  "/jobs",
  "/workspaces",
  "/cron",
  "/manage/flows",
  "/manage/contacts",
  "/manage/teams",
  "/manage/active-agents/by-project",
  "/manage/memories",
  "/activity",
  "/dashboard",
  "/debug/sessions",
  "/search",
  "/project/default",
];
const PROBE_WIDTHS = [768, 900, 1024, 1280, 1440];
const SHOT_SIZES = [
  { name: "desktop", width: 1280, height: 800, touch: false },
  { name: "tablet", width: 820, height: 1000, touch: false },
  { name: "phone", width: 390, height: 844, touch: true },
];

/** Runs in the page: what the page draws that sits under a corner button. */
function hitsUnderCorner() {
  const corner = [...document.querySelectorAll("[data-shell-corner-root] button")]
    .map((button) => button.getBoundingClientRect())
    .filter((rect) => rect.width > 0 && rect.height > 0);
  const column = document.querySelector("[data-shell-page-column]");
  if (!column || corner.length === 0) return { corner: corner.length, hits: [] };
  const inCorner = (node) => node.parentElement?.closest("[data-shell-corner-layer], [data-shell-search-layer]");
  const overlap = (rect) => corner.some((c) => (
    Math.min(rect.right, c.right) - Math.max(rect.left, c.left) > 1
    && Math.min(rect.bottom, c.bottom) - Math.max(rect.top, c.top) > 1
  ));
  const shown = (el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const hits = [];
  const interactive = "button, a[href], input, select, textarea, [role=tab], [role=button], [role=combobox], [role=switch]";
  for (const el of column.querySelectorAll(interactive)) {
    if (inCorner(el) || !shown(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && overlap(rect)) {
      hits.push(`${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40)}"`);
    }
  }
  const walker = document.createTreeWalker(column, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent.trim() || inCorner(node) || !node.parentElement || !shown(node.parentElement)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    if ([...range.getClientRects()].some((rect) => rect.width > 0 && overlap(rect))) {
      hits.push(`text "${node.textContent.trim().slice(0, 40)}"`);
    }
  }
  return { corner: corner.length, hits: [...new Set(hits)] };
}

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const errors = [];

async function open({ route, width, height, touch = false, theme = "light" }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: touch ? 2 : 1,
    hasTouch: touch,
    isMobile: touch,
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`${route}: ${error.message.slice(0, 200)}`));
  for (let attempt = 0; ; attempt += 1) {
    try {
      await page.goto(`${base}/dev-cards/gallery-header-clearance.html?route=${encodeURIComponent(route)}&theme=${theme}`, { waitUntil: "load", timeout: 60_000 });
      await page.waitForSelector("body[data-gallery-ready]", { timeout: 30_000 });
      break;
    } catch (error) {
      if (attempt >= 1) throw error;
    }
  }
  // The page's own lazy chunk and its first reads settle.
  await page.waitForTimeout(1200);
  return { context, page };
}

if (mode === "probe") {
  for (const route of PROBE_ROUTES) {
    for (const width of PROBE_WIDTHS) {
      const { context, page } = await open({ route, width, height: 900 });
      const headerPresent = await page.evaluate(() => Boolean(document.querySelector("[data-page-shell-sticky-header], h1")));
      const { corner, hits } = await page.evaluate(hitsUnderCorner);
      for (const hit of hits) console.log(`HIT ${route} ${width} ${hit}`);
      console.log(`PROBE ${route} ${width} corner=${corner} header=${headerPresent} hits=${hits.length}`);
      await context.close();
    }
  }
} else {
  const routes = routesArg ? routesArg.split(",") : ["/trash?scope=all"];
  for (const theme of ["light", "dark"]) {
    for (const route of routes) {
      for (const size of SHOT_SIZES) {
        const { context, page } = await open({ route, theme, ...size, height: size.height });
        const name = `${route.split("?")[0].replace(/^\//, "").replace(/\//g, "-") || "home"}-${size.name}-${theme}`;
        await page.screenshot({ path: path.join(out, `${name}.png`) });
        const { hits } = await page.evaluate(hitsUnderCorner);
        console.log(`SHOT ${name} hits=${hits.length}${hits.length ? ` ${hits.join("; ")}` : ""}`);
        // Trash: one chat selected, so the selection actions show in the header.
        if (route.startsWith("/trash") && size.name !== "phone") {
          await page.getByRole("checkbox", { name: /^Select / }).first().click();
          await page.waitForTimeout(300);
          await page.screenshot({ path: path.join(out, `${name}-selected.png`) });
          const selected = await page.evaluate(hitsUnderCorner);
          console.log(`SHOT ${name}-selected hits=${selected.hits.length}${selected.hits.length ? ` ${selected.hits.join("; ")}` : ""}`);
        }
        await context.close();
      }
    }
  }
}

await browser.close();
if (errors.length) {
  console.log(`ERRORS ${errors.length}`);
  for (const line of [...new Set(errors)].slice(0, 40)) console.log(`  ${line}`);
}
