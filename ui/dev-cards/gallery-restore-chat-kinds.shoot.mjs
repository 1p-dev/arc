/**
 * Real-browser light + dark screenshots for the Restore review chat-kind filter (T-1207 step 7).
 * Captures empty (no chats), mixed (with cron runs left out + reviewed plan), and all-left-out states.
 * Runs on a browser runner (RUN_ON_IMAGE=browser):
 *   node dev-cards/gallery-restore-chat-kinds.shoot.mjs http://127.0.0.1:3479 /tmp/shots
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");
const base = process.argv[2] ?? "http://127.0.0.1:3479";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

const SANS =
  'body *:not(.font-mono):not(.font-mono *) { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
let failures = 0;

function emit(name, file) {
  if (process.env.SHOTS_AS_BASE64 !== "1") return;
  try {
    console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
  } catch {
    // Shot was not written.
  }
}

async function openPage(theme, view, width = 1040, height = 840) {
  const context = await browser.newContext({
    viewport: { width, height },
    colorScheme: theme,
    deviceScaleFactor: 2,
  });
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) =>
    route.fulfill({ status: 200, contentType: "text/css", body: "" }),
  );
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(`${base}/dev-cards/gallery-restore-chat-kinds.html?theme=${theme}&view=${view}`, {
    waitUntil: "networkidle",
  });
  await page.addStyleTag({ content: SANS });
  await page.waitForSelector("body[data-gallery-ready]", { state: "attached", timeout: 20000 });
  await page.waitForTimeout(300);
  return { context, page, errors };
}

async function shoot(page, name) {
  const file = path.join(out, `${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  emit(name, file);
}

for (const theme of ["light", "dark"]) {
  // 1. Empty (no chats): checkboxes omitted
  {
    const { context, page, errors } = await openPage(theme, "empty");
    try {
      await page.getByText("Researcher").waitFor({ timeout: 15000 });
      const groupCount = await page.getByRole("group", { name: "Chats" }).count();
      if (groupCount !== 0) {
        throw new Error(`expected no Chats group when backup has no chats, found ${groupCount}`);
      }
      await shoot(page, `restore-kinds-${theme}-empty`);
      console.log(JSON.stringify({ view: `empty-${theme}`, ok: errors.length === 0, errors }));
      if (errors.length > 0) failures += 1;
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ view: `empty-${theme}`, ok: false, error: String(error), errors }));
    }
    await context.close();
  }

  // 2. Mixed state: untick Cron runs and review exact plan
  {
    const { context, page, errors } = await openPage(theme, "mixed");
    try {
      await page.getByText("Nightly digest (02:00)").waitFor({ timeout: 15000 });
      const group = page.getByRole("group", { name: "Chats" });
      await group.getByRole("checkbox", { name: /Cron runs/ }).click();
      await page.getByText("Nightly digest (02:00)").waitFor({ state: "detached", timeout: 10000 });
      await page.getByRole("button", { name: "Review exact plan" }).click();
      await page.getByText("Leaves out 2 cron runs.").waitFor({ timeout: 10000 });
      await page.waitForTimeout(200);
      await shoot(page, `restore-kinds-${theme}-mixed`);
      console.log(JSON.stringify({ view: `mixed-${theme}`, ok: errors.length === 0, errors }));
      if (errors.length > 0) failures += 1;
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ view: `mixed-${theme}`, ok: false, error: String(error), errors }));
    }
    await context.close();
  }

  // 3. All left out: untick all three kinds on chat-only backup
  {
    const { context, page, errors } = await openPage(theme, "chats-only");
    try {
      await page.getByText("Q4 launch plan").waitFor({ timeout: 15000 });
      const group = page.getByRole("group", { name: "Chats" });
      await group.getByRole("checkbox", { name: /User chats/ }).click();
      await group.getByRole("checkbox", { name: /Helper chats/ }).click();
      await group.getByRole("checkbox", { name: /Cron runs/ }).click();
      await page.getByText("All chats are left out.").waitFor({ timeout: 10000 });
      const reviewDisabled = await page.getByRole("button", { name: "Review exact plan" }).isDisabled();
      if (!reviewDisabled) {
        throw new Error("expected Review exact plan to be disabled when all chats are left out");
      }
      await page.waitForTimeout(200);
      await shoot(page, `restore-kinds-${theme}-all-left-out`);
      console.log(JSON.stringify({ view: `all-left-out-${theme}`, ok: errors.length === 0, errors }));
      if (errors.length > 0) failures += 1;
    } catch (error) {
      failures += 1;
      console.log(JSON.stringify({ view: `all-left-out-${theme}`, ok: false, error: String(error), errors }));
    }
    await context.close();
  }
}

await browser.close();
process.exit(failures ? 1 : 0);
