/**
 * Real-Chromium visual & click proof for A-1127-20 across all 4 surfaces:
 * - React gallery (Alerts/Bell standalone card, chat-embedded decision card, chat UiSurface card, read-only share)
 * - Live arc app (`runtime/assets/apps/arc-live/` under its real CSP) on Now and Decisions tabs
 *
 * Run on a browser runner (`RUN_ON_IMAGE=browser`) after starting vite or vite preview serving `dev-cards/`:
 *   node dev-cards/gallery-card-workspace-links.shoot.mjs <base-url> <out-dir>
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const [base, outArg] = process.argv.slice(2);
if (!base || !outArg) throw new Error("usage: gallery-card-workspace-links.shoot.mjs <base-url> <out-dir>");
const out = path.resolve(outArg);
mkdirSync(out, { recursive: true });

const appDir = path.resolve(here, "../../runtime/assets/apps/arc-live");
const shippedDir = path.resolve(here, "../../runtime/assets/apps");
// Arc's scrollbar script, which the page names by its address in the web UI (`ui/public/`).
const SCROLLBAR = "html-preview-scrollbar.js";
const scrollbarFile = path.resolve(here, "../public", SCROLLBAR);
const sampleFile = path.resolve(here, "arc-live-sample.js");
const cspSource = readFileSync(path.resolve(here, "../../runtime/src/apps/app-csp.ts"), "utf8");
const sandbox = /APP_DOCUMENT_SANDBOX = "([^"]+)"/.exec(cspSource)?.[1];
const directives = [...(/APP_DOCUMENT_DIRECTIVES = \[([\s\S]*?)\]/.exec(cspSource)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
if (!sandbox || directives.length < 5) throw new Error("could not read the app CSP from app-csp.ts");
const CSP = [sandbox, ...directives].join("; ");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
const ARC_ORIGIN = "http://arc-live.test";

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
];
const THEMES = ["light", "dark"];

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const errors = [];
const report = { gallery: {}, arcLive: {} };

// 1. React gallery: Alerts/Bell standalone, chat-embedded question, chat UiSurface card, read-only share.
for (const vp of VIEWPORTS) {
  for (const theme of THEMES) {
    const key = `${vp.name}-${theme}`;
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      colorScheme: theme,
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    page.on("pageerror", (err) => errors.push(`gallery/${key}: pageerror ${String(err)}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`gallery/${key}: console ${msg.text()}`);
    });
    await page.goto(`${base}/dev-cards/gallery-card-workspace-links.html?theme=${theme}`, { waitUntil: "load", timeout: 60_000 });
    try {
      await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 30_000 });
    } catch (err) {
      console.error(`gallery/${key} wait failed; errors=${JSON.stringify(errors)}`);
      throw err;
    }
    await page.waitForTimeout(250);

    const facts = await page.evaluate(() => {
      const sec = (id) => document.querySelector(`[data-section="${id}"]`);
      const anchors = (id) => [...(sec(id)?.querySelectorAll("a") ?? [])].map((a) => ({ text: a.textContent?.trim(), href: a.getAttribute("href"), target: a.getAttribute("target"), rel: a.getAttribute("rel") }));
      const buttons = (id) => [...(sec(id)?.querySelectorAll("button") ?? [])].map((b) => ({ text: b.textContent?.trim(), title: b.getAttribute("title") }));
      const rawWsHref = [...document.querySelectorAll("a")].some((a) => /^workspace:/i.test(a.getAttribute("href") || ""));
      return {
        sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        rawWsHref,
        standaloneAnchors: anchors("standalone-question"),
        chatQuestionButtons: buttons("chat-question"),
        ownerCardAnchors: anchors("chat-card-owner"),
        readOnlyCardAnchors: anchors("chat-card-readonly"),
      };
    });

    await page.screenshot({ path: path.join(out, `cards-workspace-links-${key}.png`), fullPage: true });

    // Interactive click proof on desktop-light (no visual noise in the rest shot above).
    if (key === "desktop-light") {
      await page.locator('[data-section="chat-question"] button', { hasText: "skill-notes.md" }).click();
      await page.locator('[data-section="chat-card-owner"] a', { hasText: "Open skill-notes.md" }).click();
      await page.locator('[data-section="chat-card-owner"] [data-view="Card"]', { hasText: "launch-checklist.md" }).click();
      await page.locator('[data-section="chat-card-owner"] a', { hasText: "release notes" }).click();
      await page.waitForSelector("[data-opened-log]", { timeout: 5_000 });
      facts.openedLog = (await page.locator("[data-opened-log]").textContent())?.trim().split("\n") ?? [];
    }

    report.gallery[key] = facts;
    if (facts.sideways) errors.push(`gallery/${key}: sideways overflow`);
    if (facts.rawWsHref) errors.push(`gallery/${key}: raw workspace:// in DOM href`);
    if (facts.standaloneAnchors.filter((a) => a.href?.startsWith("/workspaces/ws-websites")).length !== 2) {
      errors.push(`gallery/${key}: expected 2 accessible workspace anchors in standalone-question`);
    }
    if (facts.standaloneAnchors.some((a) => a.href?.includes("ws-private"))) {
      errors.push(`gallery/${key}: denied ws-private leaked as anchor in standalone-question`);
    }
    if (facts.chatQuestionButtons.length !== 2) {
      errors.push(`gallery/${key}: expected 2 accessible workspace buttons in chat-question`);
    }
    if (facts.ownerCardAnchors.filter((a) => a.href?.startsWith("/workspaces/ws-websites")).length !== 3) {
      errors.push(`gallery/${key}: expected 3 accessible workspace anchors in chat-card-owner (Link, Card, Text)`);
    }
    if (facts.ownerCardAnchors.some((a) => a.href?.includes("ws-private"))) {
      errors.push(`gallery/${key}: denied ws-private leaked as anchor in chat-card-owner`);
    }
    if (facts.readOnlyCardAnchors.some((a) => a.href?.startsWith("/workspaces/"))) {
      errors.push(`gallery/${key}: workspace anchor leaked in read-only share card`);
    }
    if (key === "desktop-light") {
      const expected = [
        "question-chat:ws-websites/arc/work/skill-notes.md",
        "ui-card:ws-websites/arc/work/skill-notes.md",
        "ui-card:ws-websites/arc/work/launch-checklist.md",
        "ui-card:ws-websites/arc/release.md",
      ];
      if (JSON.stringify(facts.openedLog) !== JSON.stringify(expected)) {
        errors.push(`gallery/${key}: openedLog mismatch: ${JSON.stringify(facts.openedLog)}`);
      }
    }

    await context.close();
  }
}

// 2. Live arc app (`runtime/assets/apps/arc-live/`) under real CSP with workspace:// links in a Needs card.
for (const vp of VIEWPORTS) {
  for (const theme of THEMES) {
    const key = `${vp.name}-${theme}`;
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      colorScheme: theme,
      deviceScaleFactor: 1,
      timezoneId: "Europe/Malta",
    });
    const page = await context.newPage();
    await page.addInitScript((mode) => {
      const put = () => document.documentElement && document.documentElement.setAttribute("data-theme", mode);
      put();
      document.addEventListener("DOMContentLoaded", put);
    }, theme);
    await page.addInitScript(() => {
      document.addEventListener("DOMContentLoaded", () => {
        const style = document.createElement("style");
        style.textContent = ':root { --font: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif; }';
        document.head.appendChild(style);
      });
    });
    page.on("pageerror", (err) => errors.push(`arc-live/${key}: pageerror ${String(err)}`));
    page.on("console", (msg) => {
      if (msg.type() === "error" || /Content Security Policy/.test(msg.text())) {
        errors.push(`arc-live/${key}: console ${msg.text()}`);
      }
    });
    await page.route(`${ARC_ORIGIN}/**`, async (route) => {
      const name = new URL(route.request().url()).pathname.replace(/^\/+/, "") || "index.html";
      if (name === "favicon.ico" || name.startsWith("__avatars__/")) return route.fulfill({ status: 204, body: "" });
      const file = name === SCROLLBAR ? scrollbarFile : name.startsWith("__ui/") ? path.join(shippedDir, path.basename(name)) : path.join(appDir, path.basename(name));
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
    await page.addInitScript({ path: sampleFile });
    await page.addInitScript(() => {
      const data = window.__arcLiveSample(Date.now(), { calm: false });
      const wsNeed = data.needs.items.find((n) => n.id === "req-7a20e8");
      if (wsNeed) {
        wsNeed.question = "Approve the updated **card workspace links** skill?";
        wsNeed.context =
          "I recommend **Approve** after reading the skill notes.\n- Notes: [skill-notes.md](workspace://ws-websites/arc/work/skill-notes.md)\n- Checklist: workspace://ws-websites/arc/work/checklist.md\n- Restricted (other project): [private-plan.md](workspace://ws-private/plan.md)\n- PR: https://github.com/1p-dev/arc/pull/599\n\nWith no answer I wait.";
      }
      const gw = window.__arcLiveFakeSdk(data);
      const opened = [];
      gw.open = (kind, ref) => opened.push([kind, ref]);
      gw.canOpen = (kind, ref) => Promise.resolve(kind === "workspace" && typeof ref === "string" && ref.startsWith("workspace://ws-websites/"));
      window.__arcLive = { data, gw, opened };
      window.PlayerOne = Object.freeze({ instanceId: "shots", connect: () => Promise.resolve(gw) });
    });

    await page.goto(`${ARC_ORIGIN}/index.html?chat=${encodeURIComponent("agent:main:main")}`, { waitUntil: "load", timeout: 60_000 });
    try {
      await page.waitForSelector(".a-needs .ni a.ws-link", { timeout: 20_000 });
    } catch (err) {
      console.error(`arc-live/${key} wait failed; errors=${JSON.stringify(errors)}`);
      throw err;
    }
    await page.waitForTimeout(300);

    await page.screenshot({ path: path.join(out, `arc-live-workspace-links-${key}.png`), fullPage: vp.name === "desktop" });

    const facts = await page.evaluate(() => {
      const wsLinks = [...document.querySelectorAll(".a-needs .ni a.ws-link")].map((a) => ({
        text: a.textContent?.trim(),
        href: a.getAttribute("href"),
        hasIcon: Boolean(a.querySelector("svg")),
      }));
      return {
        sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        wsLinks,
      };
    });

    if (key === "desktop-light") {
      await page.locator(".a-needs .ni a.ws-link").first().click();
      await page.locator(".a-needs .ni a.ws-link").nth(1).click();
      facts.opened = await page.evaluate(() => window.__arcLive.opened);
      // Also verify Decisions tab renders the same workspace links.
      await page.click("#tab-decisions");
      await page.waitForSelector("#panel-decisions .rc-wait a.ws-link", { timeout: 10_000 });
      facts.decisionsWsLinks = await page.locator("#panel-decisions .rc-wait a.ws-link").count();
    }

    report.arcLive[key] = facts;
    if (facts.sideways) errors.push(`arc-live/${key}: sideways overflow`);
    if (facts.wsLinks.length !== 2 || !facts.wsLinks.every((l) => l.hasIcon && l.href === "#workspace")) {
      errors.push(`arc-live/${key}: unexpected wsLinks ${JSON.stringify(facts.wsLinks)}`);
    }
    if (key === "desktop-light") {
      const expected = [
        ["workspace", "workspace://ws-websites/arc/work/skill-notes.md"],
        ["workspace", "workspace://ws-websites/arc/work/checklist.md"],
      ];
      if (JSON.stringify(facts.opened) !== JSON.stringify(expected)) {
        errors.push(`arc-live/${key}: gw.open mismatch ${JSON.stringify(facts.opened)}`);
      }
      if (facts.decisionsWsLinks !== 2) {
        errors.push(`arc-live/${key}: expected 2 ws links on Decisions tab, got ${facts.decisionsWsLinks}`);
      }
    }

    await context.close();
  }
}

await browser.close();
console.log(JSON.stringify(report, null, 2));
if (errors.length) {
  console.error(`ERRORS (${errors.length}):\n${errors.join("\n")}`);
  process.exit(1);
}
console.log("ALL REAL-BROWSER WORKSPACE LINK CHECKS PASSED");
