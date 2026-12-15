/**
 * Shots of the notices gallery (gallery-notices.tsx) at 1280 and 390 wide, light and dark. Run vite from `ui/` on a
 * free port first (`VITE_NO_HTTPS=1 npx vite --port 3412 --strictPort --host 127.0.0.1`), then:
 *
 *   node ui/dev-cards/gallery-notices.shoot.mjs http://127.0.0.1:3412 .local/cards-shots/ui-notices/before
 *
 * One PNG per case, theme and width (`<case>-<theme>-<width>.png`), and `result.json` with each case's surface as
 * drawn (the outermost notice box's radius, shadow, border, background, padding and the type of its first line), so
 * a before and an after can be compared by numbers as well as by eye. The modal and the two toasters overlay the
 * page, so each is taken in a page load of its own. `--only <id,id>` limits the cases. Chrome is the keyring-free
 * launch (private-repo/1p/plans/ui-cards/decisions/2026-oct/01-scope-and-standard.md 34).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const valued = new Set(["--widths", "--themes", "--only"]);
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !valued.has(all[i - 1] ?? ""));
const base = positional[0] ?? "http://127.0.0.1:3412";
const out = path.resolve(positional[1] ?? ".local/cards-shots/ui-notices/shots");
const widths = arg("--widths", "1280,390").split(",").map(Number);
const themes = arg("--themes", "light,dark").split(",");
const only = arg("--only", null)?.split(",");
const chrome = process.env.CARDS_CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The overlays, each shot alone: the case id and the element to frame. */
const OVERLAYS = {
  "api-key-warning": '[role="alertdialog"]',
  "toast-sonner": "[data-sonner-toast]",
  "toast-radix": "li[data-state]",
};

/** The outermost box that draws a surface inside a case, and how it is drawn. */
function measure(section) {
  const skip = new Set(["g-label", "g-line"]);
  const boxes = [...section.querySelectorAll("*")].filter((el) => {
    if ([...el.classList].some((c) => skip.has(c)) || el.closest(".g-label")) return false;
    const s = getComputedStyle(el);
    const painted = s.boxShadow !== "none" || s.borderTopWidth !== "0px" || s.borderLeftWidth !== "0px" || (s.backgroundColor !== "rgba(0, 0, 0, 0)" && s.backgroundColor !== "transparent");
    return painted && el.getBoundingClientRect().height > 12;
  });
  const el = boxes[0];
  if (!el) return null;
  const s = getComputedStyle(el);
  const b = el.getBoundingClientRect();
  const text = [...el.querySelectorAll("*")].find((n) => n.childElementCount === 0 && (n.textContent || "").trim().length > 2) ?? el;
  const t = getComputedStyle(text);
  return {
    box: { w: Math.round(b.width), h: Math.round(b.height) },
    radius: s.borderRadius,
    shadow: s.boxShadow,
    border: `${s.borderTopWidth} ${s.borderTopColor} / left ${s.borderLeftWidth} ${s.borderLeftColor}`,
    background: s.backgroundColor,
    padding: s.padding,
    margin: s.margin,
    text: { size: t.fontSize, weight: t.fontWeight, lh: t.lineHeight, color: t.color },
  };
}

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"],
});

async function open(page, query) {
  await page.goto(`${base}/dev-cards/gallery-notices.html?${query}`, { waitUntil: "networkidle" });
  await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 60000 });
}

const result = {};
for (const theme of themes) {
  for (const width of widths) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1, colorScheme: theme });
    const page = await context.newPage();
    const key = `${theme}-${width}`;
    result[key] = {};
    const overlays = Object.keys(OVERLAYS).filter((id) => !only || only.includes(id));
    const query = new URLSearchParams({ theme, skip: Object.keys(OVERLAYS).join(",") });
    if (only) query.set("only", only.join(","));
    await open(page, query);
    for (const section of await page.locator("[data-section]").all()) {
      const id = await section.getAttribute("data-section");
      await section.scrollIntoViewIfNeeded();
      await sleep(120);
      await section.screenshot({ path: path.join(out, `${id}-${key}.png`) });
      result[key][id] = await section.evaluate(measure);
    }
    for (const id of overlays) {
      await open(page, new URLSearchParams({ theme, only: id }));
      await sleep(700);
      // The union of the overlay's boxes (the toasts are positioned inside a zero-size list), with a margin for the shadow
      const clip = await page.evaluate((sel) => {
        const rs = [...document.querySelectorAll(sel)].map((el) => el.getBoundingClientRect()).filter((r) => r.height > 0);
        const x = Math.max(0, Math.min(...rs.map((r) => r.left)) - 24);
        const y = Math.max(0, Math.min(...rs.map((r) => r.top)) - 24);
        const r = Math.min(window.innerWidth, Math.max(...rs.map((r) => r.right)) + 24);
        const b = Math.min(window.innerHeight, Math.max(...rs.map((r) => r.bottom)) + 24);
        return { x, y, width: r - x, height: b - y };
      }, OVERLAYS[id]);
      await page.screenshot({ path: path.join(out, `${id}-${key}.png`), clip });
      result[key][id] = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        const s = getComputedStyle(el);
        return { radius: s.borderRadius, shadow: s.boxShadow, border: `${s.borderTopWidth} ${s.borderTopColor}`, background: s.backgroundColor, padding: s.padding };
      }, OVERLAYS[id]);
    }
    await context.close();
    console.log(key, Object.keys(result[key]).length);
  }
}
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 1));
await browser.close();
