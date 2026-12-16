/**
 * Shots and measurements of the chart gallery (gallery-chart.tsx) at 1280 and 390 wide, light and dark, and its
 * draw-in. Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3439 --strictPort --host
 * 127.0.0.1`), then:
 *
 *   node ui/dev-cards/gallery-chart.shoot.mjs http://127.0.0.1:3439 .local/cards-shots/chart/gallery [widths] [themes] [sections]
 *
 * Writes each section as a PNG per width and theme, and `measure.json`: per width and theme, each chart's layout, its
 * room and the drawing's width, the type and colours its words and marks are drawn in (read from the computed styles,
 * beside the reply's caption type), the page's overflow and any page error; and the draw-in: with the cards drawn as
 * arriving after load (`?entrance=move`), the chart animations the page runs and each one's delay plus duration, with
 * motion allowed and with reduced motion (none). Chrome is the keyring-free launch the repo requires (DECISIONS 34).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const BASE = process.argv[2] ?? "http://127.0.0.1:3439";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/chart/gallery");
const WIDTHS = (process.argv[4] ?? "1280,390").split(",").map(Number);
const THEMES = (process.argv[5] ?? "light,dark").split(",");
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
const SECTIONS = (process.argv[6] ?? "spending,scores,poll,scores-two,spending-years").split(",");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs in the page: one chart's layout, room and drawing, and the type and colours of its parts. */
const measureChart = (section) => {
  const scope = document.querySelector(`[data-section="${section}"]`);
  const figure = scope?.querySelector("figure.uc-chart");
  if (!figure) return null;
  const svg = figure.querySelector("svg");
  const style = (el, ...props) => (el ? Object.fromEntries(props.map((prop) => [prop, getComputedStyle(el)[prop]])) : null);
  const box = (el) => (el ? Math.round(el.getBoundingClientRect().width * 100) / 100 : null);
  const reply = scope.querySelector("[data-reply] p");
  return {
    layout: figure.getAttribute("data-layout"),
    room: figure.clientWidth,
    drawing: box(svg),
    height: Math.round(svg.getBoundingClientRect().height),
    leftEdge: Math.round((figure.getBoundingClientRect().left - (reply?.getBoundingClientRect().left ?? 0)) * 100) / 100,
    bars: figure.querySelectorAll("path.uc-chart-bar").length,
    dim: figure.querySelectorAll("path.uc-chart-bar[data-dim]").length,
    lines: figure.querySelectorAll("path.uc-chart-line").length,
    dots: figure.querySelectorAll("circle.uc-chart-dot").length,
    values: [...figure.querySelectorAll("text.uc-chart-value")].map((t) => t.textContent),
    // A second series (lanes/chart.md, "Second series"): the legend's entries, each on one line or not, and two
    // values at one label meeting (their boxes overlapping).
    legend: [...figure.querySelectorAll(".uc-chart-legend span")].map((span) => span.textContent),
    legendLines: (() => {
      const legend = figure.querySelector(".uc-chart-legend");
      return legend ? Math.round(legend.getBoundingClientRect().height / 18) : 0;
    })(),
    valuesMeet: (() => {
      const boxes = [...figure.querySelectorAll("text.uc-chart-value, text:not([class]), text.uc-chart-name")].map((t) => t.getBoundingClientRect());
      return boxes.some((a, i) => boxes.some((b, j) => j > i && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom));
    })(),
    labels: [...figure.querySelectorAll("text:not(.uc-chart-value):not(.uc-chart-tick)")].map((t) => t.textContent),
    ticks: [...figure.querySelectorAll("text.uc-chart-tick")].map((t) => t.textContent),
    // Words past the drawing's edges: a label or a value cut off by the card.
    spill: [...figure.querySelectorAll("text")].filter((t) => {
      const r = t.getBoundingClientRect();
      const f = figure.getBoundingClientRect();
      return r.left < f.left - 1 || r.right > f.right + 1;
    }).map((t) => t.textContent),
    listItems: [...figure.querySelectorAll("ul.uc-sr li")].map((li) => li.textContent),
    caption: figure.querySelector("figcaption")?.textContent ?? null,
    type: {
      value: style(figure.querySelector("text.uc-chart-value"), "fontSize", "fontWeight", "fill", "fontVariantNumeric", "fontFamily"),
      label: style(figure.querySelector("text:not([class])") ?? figure.querySelector("text.uc-chart-name"), "fontSize", "fill"),
      bar: style(figure.querySelector("path.uc-chart-bar:not([data-dim])"), "fill", "fillOpacity"),
      dimBar: style(figure.querySelector("path.uc-chart-bar[data-dim]"), "fill", "fillOpacity"),
      line: style(figure.querySelector("path.uc-chart-line:not([data-compare])"), "stroke", "strokeWidth", "strokeLinejoin"),
      compare: style(figure.querySelector("path.uc-chart-line[data-compare]"), "stroke", "strokeWidth", "strokeDasharray"),
      compareDot: style(figure.querySelector("circle.uc-chart-dot[data-compare]"), "fill", "stroke"),
      compareValue: style(figure.querySelector("text.uc-chart-value[data-compare]"), "fill"),
      legend: style(figure.querySelector(".uc-chart-legend"), "fontSize", "color"),
      grid: style(figure.querySelector("line.uc-chart-grid"), "stroke"),
      base: style(figure.querySelector("line.uc-chart-base"), "stroke"),
      caption: style(figure.querySelector("figcaption"), "fontSize", "color", "paddingTop"),
    },
    replyCaption: style(document.querySelector(".uc-chart-caption"), "fontSize"),
  };
};

/** Runs in the page: the chart animations running now, each with its delay plus duration in ms. */
const chartAnimations = () =>
  document
    .getAnimations()
    .filter((animation) => animation.effect?.target?.closest?.("figure.uc-chart"))
    .map((animation) => {
      const timing = animation.effect.getTiming();
      return { name: animation.animationName ?? null, target: animation.effect.target.getAttribute("class"), total: (timing.delay ?? 0) + Number(timing.duration) };
    });

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { startedAt: new Date().toISOString(), base: BASE, runs: {}, drawIn: {} };

try {
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const key = `${width}-${theme}`;
      const run = (result.runs[key] = { charts: {} });
      const context = await browser.newContext({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme, reducedMotion: "reduce" });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
      page.on("console", (message) => message.type() === "error" && errors.push(message.text().slice(0, 300)));
      await page.goto(`${BASE}/dev-cards/gallery-chart.html?theme=${theme}`, { waitUntil: "networkidle" });
      await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 30000 });
      await sleep(400);
      for (const section of SECTIONS) {
        run.charts[section] = await page.evaluate(measureChart, section);
        const locator = page.locator(`[data-section="${section}"]`);
        await locator.scrollIntoViewIfNeeded();
        await sleep(150);
        await locator.screenshot({ path: path.join(OUT, `${section}-${key}.png`) });
      }
      run.overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      run.diagnostics = await page.evaluate(() => document.querySelectorAll('[data-ui-cards="diagnostics"], [role="alert"]').length);
      run.errors = errors;
      await context.close();
    }
  }

  // The draw-in: the cards drawn as arriving after load, with motion allowed and under reduced motion.
  for (const reducedMotion of ["no-preference", "reduce"]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 1, reducedMotion });
    const page = await context.newPage();
    await page.goto(`${BASE}/dev-cards/gallery-chart.html?entrance=move`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("figure.uc-chart", { timeout: 30000 });
    const running = await page.evaluate(chartAnimations);
    await sleep(600);
    const after = await page.evaluate(chartAnimations);
    if (reducedMotion === "no-preference") {
      // A frame mid-draw, for the record: the bars, and the two lines (the second wiped in beside the first).
      for (const section of ["spending", "spending-years"]) {
        await page.goto(`${BASE}/dev-cards/gallery-chart.html?entrance=move&only=${section}`, { waitUntil: "domcontentloaded" });
        await page.waitForSelector("figure.uc-chart", { timeout: 30000 });
        await sleep(90);
        await page.locator(`[data-section="${section}"]`).screenshot({ path: path.join(OUT, `draw-in-${section}-mid.png`) });
      }
    }
    result.drawIn[reducedMotion] = { running, longest: Math.max(0, ...running.map((a) => a.total)), afterSettle: after.length };
    await context.close();
  }
} finally {
  await browser.close();
}
result.endedAt = new Date().toISOString();
writeFileSync(path.join(OUT, "measure.json"), JSON.stringify(result, null, 1));
console.log(
  JSON.stringify({
    runs: Object.fromEntries(
      Object.entries(result.runs).map(([key, run]) => [
        key,
        { errors: run.errors, overflow: run.overflow, diagnostics: run.diagnostics, charts: Object.fromEntries(Object.entries(run.charts).map(([id, c]) => [id, c && `${c.layout} ${c.drawing}/${c.room} spill:${c.spill.length}`])) },
      ]),
    ),
    drawIn: Object.fromEntries(Object.entries(result.drawIn).map(([k, v]) => [k, { count: v.running.length, longest: v.longest, afterSettle: v.afterSettle }])),
  }),
);
