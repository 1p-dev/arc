/**
 * Shoots the agents list gallery (gallery-agents-list.tsx): the real sidebar with the agent picker on Mai, then on Ada
 * (a harness agent), then on the seeded Claude Code, and checks what each list holds. The rows are what the runtime's own `listSidebarChats` returned
 * for the picked agent (zz-agents-list-fixture.json), so a harness chat that the runtime lists under its starter shows
 * under Mai here. Exits 1 when a list is wrong or the page logged a console error (warnings are listed, not counted). Run vite from `ui/` on a free port
 * first, on a runner (RUN_ON_IMAGE=browser), never on the dev machine:
 *
 *   node dev-cards/gallery-agents-list.shoot.mjs http://127.0.0.1:3441 /tmp/shots <prefix> [expectBug]
 *
 * With `expectBug` the checks are turned round: they pass only when Ada's and Claude Code's chats ARE listed under Mai
 * (the picture before the runtime fix). Nothing here ships.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3441";
const out = process.argv[3] ?? "shots";
const prefix = process.argv[4] ?? "agents-list";
const expectBug = process.argv[5] === "expectBug";
mkdirSync(out, { recursive: true });

const ADA = ["Org view part 1", "Finish the UI fixes", "Adversarial review of a PR"];
const CLAUDE = ["Fix the build"];
const MAI = ["Plan the week", "Reading list for the holiday", "Org view planning"];

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
// The runner has no network: answer the two font hosts with nothing, so the page's only fonts are the OS ones.
await context.route(/https:\/\/fonts\.(googleapis|gstatic)\.com\/.*/, (route) => route.fulfill({ status: 200, contentType: "text/css", body: "" }));
const page = await context.newPage();
// Console errors and uncaught exceptions fail the run; warnings (React Router's future-flag notes, which every
// gallery's MemoryRouter prints) are listed and do not.
const problems = [];
const warnings = [];
page.on("pageerror", (error) => problems.push(`pageerror: ${error}`));
page.on("console", (message) => {
  if (message.type() === "error") problems.push(`error: ${message.text()}`);
  else if (message.type() === "warning") warnings.push(message.text().slice(0, 120));
});
const failures = [];
const report = {};

async function rows() {
  await page.waitForTimeout(700);
  return page.locator("[data-sidebar-chat-row]").evaluateAll((nodes) =>
    nodes.map((node) => ({
      text: (node.textContent ?? "").replace(/\s+/g, " ").trim(),
      badge: node.querySelector("[data-sidebar-chat-harness]")?.textContent?.trim() ?? null,
    })),
  );
}

async function pick(name) {
  // The picker leaves out the agent already picked (the row above it shows that one), so a scope that already reads
  // as `name` needs no click.
  const label = (await page.locator("[data-sidebar-agent-switcher]").textContent()) ?? "";
  report.scopeBeforePick = [...(report.scopeBeforePick ?? []), `${name}: ${label.trim()}`];
  if (label.includes(name)) return;
  await page.locator("[data-sidebar-agent-switcher]").click();
  await page.locator("[data-sidebar-agent-picker]").getByRole("button", { name, exact: true }).click();
  await page.waitForFunction((label) => document.querySelector("[data-sidebar-agent-switcher]")?.textContent?.includes(label), name);
}

const has = (list, title) => list.some((row) => row.text.includes(title));

await page.goto(`${base}/dev-cards/gallery-agents-list.html`, { waitUntil: "networkidle" });
await page.waitForSelector("[data-sidebar-agent-switcher]");

await pick("Mai");
const mai = await rows();
report.mai = mai;
await page.screenshot({ path: path.join(out, `${prefix}-mai.png`), clip: { x: 0, y: 0, width: 420, height: 800 } });
for (const title of MAI) if (!has(mai, title)) failures.push(`Mai's list is missing its own chat "${title}"`);
for (const title of [...ADA, ...CLAUDE]) {
  const listed = has(mai, title);
  if (expectBug ? !listed : listed) failures.push(`"${title}" ${listed ? "is" : "is not"} listed under Mai`);
}

/** A harness agent's list: its own chats, each with the harness badge, and none of the others'. */
async function checkHarnessAgent(name, key, own, others) {
  await pick(name);
  const list = await rows();
  report[key] = list;
  await page.screenshot({ path: path.join(out, `${prefix}-${key}.png`), clip: { x: 0, y: 0, width: 420, height: 800 } });
  for (const title of own) {
    const row = list.find((entry) => entry.text.includes(title));
    if (!row) failures.push(`${name}'s list is missing "${title}"`);
    else if (!row.badge) failures.push(`"${title}" has no harness badge under ${name}`);
  }
  for (const title of others) if (has(list, title)) failures.push(`"${title}" is listed under ${name}`);
}
await checkHarnessAgent("Ada", "ada", ADA, [...MAI, ...CLAUDE]);
await checkHarnessAgent("Claude Code", "claude", CLAUDE, [...MAI, ...ADA]);

report.problems = problems;
report.warnings = warnings;
report.failures = failures;
writeFileSync(path.join(out, `${prefix}-check.json`), JSON.stringify(report, null, 2));
const show = (list) => list.map((r) => `${r.text}${r.badge ? ` [${r.badge}]` : ""}`);
console.log(JSON.stringify({ mai: show(mai), ada: show(report.ada), claude: show(report.claude), problems, warnings, failures }, null, 2));
await browser.close();
process.exit(problems.length > 0 || failures.length > 0 ? 1 : 0);
