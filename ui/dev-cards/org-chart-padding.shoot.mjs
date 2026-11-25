/**
 * Shots of the org chart over an arc with long names (`gallery-org-chart.html?tree=real&wide=1`): the group boxes (the
 * trays under a lead), the nodes' faces and names, and what the lines say. It writes `chart-<tag>.png` (the chart's card)
 * and `group-<tag>.png` (the first tray, close up), and prints what a person would notice: each node's name box against
 * its text, and the gap between a tray's edge and the faces inside it. Run on a runner (RUN_ON_IMAGE=browser), from ui/,
 * with vite on 127.0.0.1:3441:
 *
 *   node dev-cards/org-chart-padding.shoot.mjs http://127.0.0.1:3441 <out-dir> <tag>
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");
const [base, out, tag = "now"] = process.argv.slice(2);
if (!base || !out) throw new Error("usage: org-chart-padding.shoot.mjs <base-url> <out-dir> [tag]");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("console", (message) => message.type() === "error" && errors.push(`console ${message.text()}`));
await page.goto(`${base}/dev-cards/gallery-org-chart.html?tree=real&wide=1`, { waitUntil: "load", timeout: 60_000 });
await page.waitForSelector("[data-org-chart-node]");
await page.getByRole("button", { name: "Fit to the view" }).click();
await page.evaluate(() => document.fonts.ready.then(() => undefined));
await page.waitForTimeout(600);

const facts = await page.evaluate(() => {
  const nodes = [...document.querySelectorAll("[data-org-chart-panel] [data-org-chart-node]")].map((node) => {
    const spans = [...node.querySelectorAll("span")].filter((span) => span.textContent && span.querySelector("img") === null && span.className.includes("text-"));
    return {
      id: node.getAttribute("data-org-chart-node"),
      cut: spans.filter((span) => span.scrollWidth > span.clientWidth + 1 || span.scrollHeight > span.clientHeight + 1).map((span) => span.textContent),
    };
  });
  const trays = [...document.querySelectorAll("[data-org-chart-panel] ul[aria-label^='Under'].rounded-3xl")].map((tray) => {
    const box = tray.getBoundingClientRect();
    const faces = [...tray.querySelectorAll("[data-org-chart-node] > span:first-child")].map((face) => face.getBoundingClientRect());
    const top = Math.min(...faces.map((f) => f.top)) - box.top;
    const left = Math.min(...faces.map((f) => f.left)) - box.left;
    return { label: tray.getAttribute("aria-label"), faceToTop: Math.round(top), faceToLeft: Math.round(left), width: Math.round(box.width) };
  });
  return { nodes, trays };
});
await page.locator("[data-org-chart-panel]").screenshot({ path: path.join(out, `chart-${tag}.png`) });
const tray = page.locator("[data-org-chart-panel] ul[aria-label^='Under'].rounded-3xl").first();
await tray.screenshot({ path: path.join(out, `group-${tag}.png`) });
console.log(JSON.stringify({ tag, trays: facts.trays, cutText: facts.nodes.filter((n) => n.cut.length > 0) }));
await browser.close();
console.log(errors.length ? `errors:\n${errors.join("\n")}` : "no console errors");
