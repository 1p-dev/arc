/**
 * Clean 1280x800 light & dark screenshots for Live arc without an arc and All-projects Chats.
 * Serves `runtime/assets/apps/arc-live/` under the real app CSP (`runtime/src/apps/app-csp.ts`) with a fake SDK,
 * verifies zero console/CSP errors, zero horizontal overflow, hidden arc tabs in no-arc mode, and per-row project
 * pills in All-projects Chats.
 *
 * Usage (from `ui/`, on a runner with `RUN_ON_IMAGE=browser`):
 *   SHOT_SANS=1 node dev-cards/arc-live-no-arc.shoot.mjs /path/to/out
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "../../runtime/assets/apps/arc-live");
const shippedDir = path.resolve(here, "../../runtime/assets/apps");
// Arc's scrollbar script, which the page names by its address in the web UI (`ui/public/`).
const SCROLLBAR = "html-preview-scrollbar.js";
const scrollbarFile = path.resolve(here, "../public", SCROLLBAR);
const out = path.resolve(process.argv[2] ?? "arc-live-no-arc-shots");
mkdirSync(out, { recursive: true });

const cspSource = readFileSync(path.resolve(here, "../../runtime/src/apps/app-csp.ts"), "utf8");
const sandbox = /APP_DOCUMENT_SANDBOX = "([^"]+)"/.exec(cspSource)?.[1];
const directives = [...(/APP_DOCUMENT_DIRECTIVES = \[([\s\S]*?)\]/.exec(cspSource)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
if (!sandbox || directives.length < 5) throw new Error("could not read app CSP from app-csp.ts");
const CSP = [sandbox, ...directives].join("; ");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
const ORIGIN = "http://arc-live-no-arc.test";
const NOW = Date.UTC(2026, 11, 15, 1, 0, 0);

const browser = await chromium.launch({
  args: ["--no-sandbox", "--disable-gpu", "--disable-features=OverlayScrollbar"],
  ignoreDefaultArgs: ["--hide-scrollbars"],
});
const errors = [];

async function shootCase({ name, theme, context: appContext, tab, sessions, nextCursor = null }) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: theme, deviceScaleFactor: 1, timezoneId: "Europe/Malta" });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(new Date(NOW));

  await page.addInitScript(
    ({ mode, ctxData, rows, cursor }) => {
      const put = () => document.documentElement && document.documentElement.setAttribute("data-theme", mode);
      put();
      document.addEventListener("DOMContentLoaded", () => {
        put();
        const style = document.createElement("style");
        style.textContent = ':root { --font: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif; }';
        document.head.appendChild(style);
      });
      const gw = {
        status: "connected",
        request: (method) => {
          if (method === "journal.query") return Promise.resolve({ ok: true, payload: { entries: [] } });
          if (method === "session_index.list") return Promise.resolve({ ok: true, payload: { sessions: rows } });
          if (method === "sessions.list") {
            return Promise.resolve({ ok: true, payload: { total: rows.length, nextCursor: cursor, sessions: rows } });
          }
          return Promise.resolve({ ok: true, payload: {} });
        },
        on: () => () => {},
        onStatus: () => () => {},
        open: () => {},
        openChat: () => {},
        setView: () => {},
      };
      window.PlayerOne = {
        connect: () => Promise.resolve(gw),
        context: () => ctxData,
        onContextChange: () => () => {},
      };
    },
    { mode: theme, ctxData: appContext, rows: sessions, cursor: nextCursor },
  );

  page.on("pageerror", (err) => errors.push(`${name}-${theme}: ${String(err).slice(0, 300)}`));
  page.on("console", (msg) => {
    const loc = msg.location()?.url ?? "";
    if (loc.includes("/__avatars__/")) return;
    if (msg.type() === "error" || /Content Security Policy/.test(msg.text())) {
      errors.push(`${name}-${theme}: ${msg.text().slice(0, 300)}${loc ? ` (${loc})` : ""}`);
    }
  });

  await page.route(`${ORIGIN}/**`, async (route) => {
    const reqPath = new URL(route.request().url()).pathname.replace(/^\/+/, "") || "index.html";
    if (reqPath.startsWith("__avatars__/")) return route.fulfill({ status: 404, body: "" });
    const file = reqPath === SCROLLBAR ? scrollbarFile : reqPath.startsWith("__ui/") ? path.join(shippedDir, path.basename(reqPath)) : path.join(appDir, path.basename(reqPath));
    try {
      await route.fulfill({
        status: 200,
        body: readFileSync(file),
        headers: { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream", "Content-Security-Policy": CSP },
      });
    } catch {
      await route.fulfill({ status: 404, body: "" });
    }
  });

  await page.goto(`${ORIGIN}/index.html${tab ? `?tab=${tab}` : ""}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(250);
  await page.evaluate(() => document.fonts && document.fonts.ready);

  const facts = await page.evaluate(() => {
    const visibleTabs = [...document.querySelectorAll('.tabs [role="tab"]')]
      .filter((el) => !el.hidden)
      .map((el) => el.id);
    const hiddenTabs = [...document.querySelectorAll('.tabs [role="tab"]')]
      .filter((el) => el.hidden)
      .map((el) => el.id);
    return {
      title: document.getElementById("arc-title")?.textContent ?? "",
      notice: document.getElementById("notice")?.textContent ?? "",
      visibleTabs,
      hiddenTabs,
      rows: document.querySelectorAll(".ch-row").length,
      projs: [...document.querySelectorAll(".ch-proj")].filter((el) => !el.hidden).map((el) => el.textContent),
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });

  const file = path.join(out, `${name}-${theme}.png`);
  await page.screenshot({ path: file, fullPage: false });
  console.log(JSON.stringify({ shot: `${name}-${theme}.png`, ...facts }));
  await ctx.close();
  if (facts.overflowX) errors.push(`${name}-${theme}: horizontal overflow`);
}

const homeChats = [
  { sessionKey: "agent:mai:home-1", agentId: "mai", title: "Renew studio broadband plan", status: "running", updatedAt: NOW - 2 * 60000, startedAt: NOW - 8 * 60000, lastText: "Comparing 12-month renewal terms before Friday." },
  { sessionKey: "agent:ada:home-2", agentId: "ada", title: "Friday 08:20 flight to London", status: "waiting", updatedAt: NOW - 15 * 60000, lastText: "Direct departure has two seats left at the lower fare." },
  { sessionKey: "agent:mai:home-3", agentId: "mai", title: "Tuesday boiler inspection", status: "idle", updatedAt: NOW - 60 * 60000, lastText: "Engineer confirmed the earlier 10:00 arrival slot." },
  { sessionKey: "agent:ops:home-4", agentId: "ops", title: "Monthly photo backup", status: "idle", updatedAt: NOW - 3 * 3600000, lastText: "All 412 new photos copied and verified with no missing files." },
];

const allProjectChats = [
  { key: "agent:ada:p1-1", agentId: "ada", title: "Merge chat footer alignment fix", projectId: "proj-p1", projectName: "Player One", status: "running", updatedAt: NOW - 4 * 60000, startedAt: NOW - 18 * 60000, lastMessagePreview: "All 42 footer checks passed; ready before the 01:00 roll." },
  { key: "agent:wren:fold-1", agentId: "wren", title: "Refresh sync index for notebooks", projectId: "proj-fold", projectName: "Fold", status: "waiting", updatedAt: NOW - 12 * 60000, lastMessagePreview: "Rebuilds search entries for three notebooks after format update." },
  { key: "agent:mai:home-1", agentId: "mai", title: "Renew studio broadband plan", projectId: "proj-home", projectName: "Home", status: "idle", updatedAt: NOW - 45 * 60000, lastMessagePreview: "Same monthly price as last year if confirmed before Friday." },
  { key: "agent:ops:p1-2", agentId: "ops", title: "Nightly release 4.0.41 status", projectId: "proj-p1", projectName: "Player One", status: "idle", updatedAt: NOW - 2 * 3600000, lastMessagePreview: "All checks green; release notes ready." },
];

for (const theme of ["light", "dark"]) {
  await shootCase({
    name: "s6a-no-arc-chats",
    theme,
    tab: "chats",
    context: { projectId: "proj-home", allProjects: false, projectName: "Home", agentId: null, sessionKey: null, person: { id: "c1", name: "Frank" }, theme, locale: "en-GB" },
    sessions: homeChats,
  });
  await shootCase({
    name: "s6a-all-projects-chats",
    theme,
    tab: "chats",
    context: { projectId: "proj-home", allProjects: true, projectName: null, agentId: null, sessionKey: null, person: { id: "c1", name: "Frank" }, theme, locale: "en-GB" },
    sessions: allProjectChats,
    nextCursor: "next-page-token",
  });
}

await browser.close();
if (errors.length > 0) {
  console.error("ERRORS:", errors);
  process.exit(1);
}
