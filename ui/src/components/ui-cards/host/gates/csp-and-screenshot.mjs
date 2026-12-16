// Gates 3 and 4 of the cards build, against a served build (serve-dist.mjs):
//
//   node ui/src/components/ui-cards/host/gates/csp-and-screenshot.mjs http://127.0.0.1:4318 <outDir>
//
// Gate 3: zero CSP violations. Two pages are loaded under the runtime's CSP:
// the app shell at `/`, which holds behind its connection gate, and
// `/cards-gate.html`, where the sample card renders on the real surface and is
// pressed and typed in. Violations are collected from `securitypolicyviolation`
// events (the listener is installed through CDP, which the CSP does not
// govern) and from console messages that mention the policy.
//
// Gate 4: at 320 by 640 the sample card is complete and nothing scrolls
// sideways: every `[data-view]` box ends inside the viewport and the document
// is no wider than the window. A screenshot is written for the eye at 320 px
// and at desktop width.
//
// Chrome is the operator's own binary with the flags that keep it off the
// desktop keyring (dev-skills/ui-performance, 2026-10-07).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { chromium } from "playwright-core";

const base = process.argv[2] ?? "http://127.0.0.1:4318";
const outDir = path.resolve(process.argv[3] ?? ".");
const CHROME = process.env.CHROME ?? path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const ARGS = ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"];

fs.mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({ executablePath: CHROME, args: ARGS, headless: true });

async function openPage(url, viewport = { width: 320, height: 640 }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const record = { url, console: [], pageErrors: [], requests: [] };
  page.on("console", (m) => record.console.push({ type: m.type(), text: m.text() }));
  page.on("pageerror", (e) => record.pageErrors.push(String(e)));
  page.on("response", (r) => record.requests.push({ url: r.url().replace(base, ""), status: r.status() }));
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      window.__cspViolations.push({
        directive: e.violatedDirective,
        blocked: e.blockedURI,
        source: e.sourceFile,
        line: e.lineNumber,
        sample: e.sample,
      });
    });
  });
  await page.goto(url, { waitUntil: "load" });
  return { page, context, record };
}

async function finish({ page, context, record }) {
  record.cspViolations = await page.evaluate(() => window.__cspViolations);
  record.cspConsole = record.console.filter((m) => /Content Security Policy|Refused to/i.test(m.text));
  await context.close();
  return record;
}

async function exerciseSurface(opened, shot) {
  const { page } = opened;
  await page.waitForSelector('[data-view="Button"]', { timeout: 15000 });
  await page.getByRole("button", { name: "Confirm" }).click();
  await page.getByLabel("Your name").fill("Grace");
  await page.waitForFunction(() => document.body.innerText.includes("Grace"));
  await page.waitForTimeout(500);
  const layout = await page.evaluate(() => {
    const boxes = [...document.querySelectorAll("[data-view]")].map((el) => {
      const r = el.getBoundingClientRect();
      return { view: el.getAttribute("data-view"), left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      documentScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      documentScrollHeight: document.documentElement.scrollHeight,
      views: boxes,
      viewCount: boxes.length,
      viewKinds: [...new Set(boxes.map((b) => b.view))].sort(),
      maxRight: Math.max(...boxes.map((b) => b.right)),
      maxBottom: Math.max(...boxes.map((b) => b.bottom)),
      minLeft: Math.min(...boxes.map((b) => b.left)),
      logLines: [...document.querySelectorAll('[data-gate="log"] li')].map((li) => li.textContent),
    };
  });
  await page.screenshot({ path: shot, fullPage: false });
  return layout;
}

// Page 1: the app shell under the CSP, held behind the connection manager.
const shell = await openPage(`${base}/`);
await shell.page.waitForTimeout(3000);
const shellRecord = await finish(shell);

// Page 2: the sample card at 320 px, rendered, pressed and typed in.
const narrow = await openPage(`${base}/cards-gate.html`);
const narrowShot = path.join(outDir, "cards-gate-320x640.png");
const layout = await exerciseSurface(narrow, narrowShot);
const narrowRecord = await finish(narrow);

// Page 3: the same at desktop width, for the eye, then a card added after
// load: its entrance is sampled three times (opacity and transform of the
// moving element) with a screenshot at each sample (DECISIONS 41).
const wide = await openPage(`${base}/cards-gate.html`, { width: 1024, height: 768 });
const wideShot = path.join(outDir, "cards-gate-1024x768.png");
const wideLayout = await exerciseSurface(wide, wideShot);
const sampleEntrance = () =>
  wide.page.evaluate(() => {
    const el = document.querySelector('[data-gate="second"] [data-entrance]');
    if (!el) return null;
    const style = getComputedStyle(el);
    return { entrance: el.getAttribute("data-entrance"), opacity: Number(style.opacity), transform: style.transform, t: performance.now() };
  });
const entrance = [];
const t0 = await wide.page.evaluate(() => performance.now());
await wide.page.click('[data-gate="add-card"]');
for (const [index, wait] of [[1, 0], [2, 100], [3, 220]]) {
  if (wait) await wide.page.waitForTimeout(wait);
  const sample = await sampleEntrance();
  await wide.page.screenshot({ path: path.join(outDir, `cards-gate-entrance-${index}.png`), fullPage: false });
  entrance.push({ ...sample, sinceClickMs: sample ? Math.round(sample.t - t0) : null });
}
await wide.page.waitForTimeout(400);
const settled = await sampleEntrance();
const wideRecord = await finish(wide);

await browser.close();

const violations = [...shellRecord.cspViolations, ...narrowRecord.cspViolations, ...wideRecord.cspViolations];
const cspConsole = [...shellRecord.cspConsole, ...narrowRecord.cspConsole, ...wideRecord.cspConsole];
const report = {
  base,
  shell: { cspViolations: shellRecord.cspViolations, cspConsole: shellRecord.cspConsole, pageErrors: shellRecord.pageErrors, consoleCount: shellRecord.console.length },
  surface: { cspViolations: narrowRecord.cspViolations, cspConsole: narrowRecord.cspConsole, pageErrors: narrowRecord.pageErrors, consoleErrors: narrowRecord.console.filter((m) => m.type === "error"), layout, screenshot: narrowShot },
  desktop: { pageErrors: wideRecord.pageErrors, logLines: wideLayout.logLines, screenshot: wideShot },
  entrance: { samples: entrance, settled, moved: settled?.entrance === "move" && settled.opacity === 1 && (settled.transform === "none" || /matrix\(1, 0, 0, 1, 0, 0\)/.test(settled.transform)) },
  gate3: { violations: violations.length, cspConsoleMessages: cspConsole.length, pass: violations.length === 0 && cspConsole.length === 0 },
  gate4: {
    viewport: "320x640",
    noHorizontalScroll: layout.documentScrollWidth <= layout.innerWidth && layout.bodyScrollWidth <= layout.innerWidth,
    complete: layout.viewKinds.join(",") === "Button,Column,Row,Text,TextField" && layout.maxRight <= layout.innerWidth && layout.maxBottom <= layout.innerHeight && layout.minLeft >= 0,
    pass: false,
  },
};
report.gate4.pass = report.gate4.noHorizontalScroll && report.gate4.complete;
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.gate3.pass && report.gate4.pass && report.entrance.moved ? 0 : 1;
