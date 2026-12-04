/**
 * Real Chrome Playwright screenshots for P5-1 (`gallery-p5-1-routing.html`):
 * - `/admin/routing`: Chat & Rules + live "What decides?" 6-step trace (desktop + mobile, light + dark)
 * - `/admin/routing/effort`: Effort defaults tab (desktop, light + dark)
 * - `/admin/routing/profiles`: Shared Routing Profiles tab (desktop, light + dark)
 * - `/admin/routing/other/images`: Other Uses > Images (`GPT Image 2` under ChatGPT + collapsed Turned off, desktop + mobile, light + dark)
 * - `/admin/routing/other/voice`: Other Uses > Voice & Audio (desktop, light + dark)
 *
 * Verifies 0 console/page errors and zero leaked raw pool UUIDs or `via:cliproxy:*` ids.
 * Run on a browser runner (`RUN_ON_IMAGE=browser`):
 *   node dev-cards/gallery-p5-1-routing.shoot.mjs http://127.0.0.1:3443 /tmp/p5-1-shots
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3443";
const out = process.argv[3] ?? "shots";
const filter = process.argv[4] ?? process.env.P5_1_SHOT_FILTER ?? "";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const phoneBrowser = await chromium.launch({
  args: [
    "--no-first-run",
    "--disable-gpu",
    "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1",
  ],
});

const SHOTS = [
  {
    name: "p5-1-chat-rules",
    route: "/admin/routing",
    waitFor: "[data-what-decides-trace]",
    sizes: [
      ["desktop", 1280, 900, false],
      ["mobile", 390, 844, true],
    ],
    fullPage: true,
    assert: (text, pageInfo) => {
      const errs = [];
      if (!text.includes("What decides?")) errs.push("Missing 'What decides?' heading");
      if (!text.includes("Session pin")) errs.push("Missing Session pin step");
      if (!text.includes("Pool account order")) errs.push("Missing Pool account order step");
      if (text.includes("pool-studio-8811")) errs.push("Leaked raw pool ID");
      if (/via:cliproxy/i.test(text)) errs.push("Leaked via:cliproxy ID");
      if (!pageInfo.defaultOrderText.includes("Claude Opus 5.5")) {
        errs.push(`Default order missing 'Claude Opus 5.5' (got: ${pageInfo.defaultOrderText})`);
      }
      if (!pageInfo.defaultOrderText.includes("GPT 5.3")) {
        errs.push(`Default order missing 'GPT 5.3' (got: ${pageInfo.defaultOrderText})`);
      }
      if (pageInfo.defaultOrderText.includes("claude-opus-5-5") || pageInfo.defaultOrderText.includes("gpt-5.3")) {
        errs.push(`Default order showed raw model id: ${pageInfo.defaultOrderText}`);
      }
      return errs;
    },
  },
  {
    name: "p5-1-effort",
    route: "/admin/routing/effort",
    waitFor: "[data-admin-routing-page]",
    sizes: [["desktop", 1280, 860, false]],
    fullPage: false,
    assert: (text) => (/via:cliproxy/i.test(text) ? ["Leaked via:cliproxy ID"] : []),
  },
  {
    name: "p5-1-profiles",
    route: "/admin/routing/profiles",
    waitFor: "[data-routing-profiles-tab]",
    sizes: [["desktop", 1280, 860, false]],
    fullPage: false,
    assert: (text) => {
      const errs = [];
      if (!text.includes("Claude Code")) errs.push("Missing Claude Code profile");
      if (!text.includes("Fast Review")) errs.push("Missing Fast Review profile");
      if (/via:cliproxy/i.test(text)) errs.push("Leaked via:cliproxy ID");
      return errs;
    },
  },
  {
    name: "p5-1-other-images",
    route: "/admin/routing/other/images",
    waitFor: '[data-kind="image-generation"]',
    sizes: [
      ["desktop", 1280, 860, false],
      ["mobile", 390, 844, true],
    ],
    fullPage: false,
    assert: (text) => {
      const errs = [];
      if (!text.includes("GPT Image 2")) errs.push("Missing GPT Image 2");
      if (!text.includes("Used automatically")) errs.push("Missing Used automatically tier");
      if (!text.includes("Only when you pick it")) errs.push("Missing Only when you pick it tier");
      if (/via:cliproxy/i.test(text)) errs.push("Leaked via:cliproxy ID");
      return errs;
    },
  },
  {
    name: "p5-1-other-voice",
    route: "/admin/routing/other/voice",
    waitFor: '[data-voice-section="speech"]',
    sizes: [["desktop", 1280, 860, false]],
    fullPage: false,
    assert: (text) => {
      const errs = [];
      if (!text.includes("ElevenLabs")) errs.push("Missing ElevenLabs row");
      if (!text.includes("Transcription")) errs.push("Missing Transcription sub-tab");
      if (/via:cliproxy/i.test(text)) errs.push("Leaked via:cliproxy ID");
      return errs;
    },
  },
];

let totalErrors = 0;

for (const theme of ["light", "dark"]) {
  for (const shot of SHOTS) {
    for (const [sizeName, width, height, touch] of shot.sizes) {
      const file = `${shot.name}-${sizeName}-${theme}.png`;
      if (filter && !file.includes(filter)) continue;
      const context = await (touch ? phoneBrowser : browser).newContext({
        viewport: { width, height },
        hasTouch: touch,
        isMobile: touch,
        colorScheme: theme,
        deviceScaleFactor: 2,
      });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      page.on("console", (msg) => {
        if (msg.type() === "error") errors.push(msg.text());
      });

      const url = `${base}/dev-cards/gallery-p5-1-routing.html?route=${encodeURIComponent(shot.route)}&theme=${theme}`;
      await page.goto(url, { waitUntil: "networkidle" });
      await page.waitForSelector("body[data-gallery-ready]");
      await page.waitForSelector(shot.waitFor);
      await page.waitForTimeout(350);
      await page.evaluate(() => document.fonts.ready);

      const pageInfo = await page.evaluate(() => {
        const text = document.body.innerText ?? "";
        const rows = [...document.querySelectorAll('[data-routing-section="default-strategy"] [data-routing-row]')];
        const defaultOrderText = rows.map((el) => el.textContent ?? "").join(" | ");
        return { text, defaultOrderText };
      });
      errors.push(...shot.assert(pageInfo.text, pageInfo));

      await page.screenshot({ path: path.join(out, file), fullPage: shot.fullPage });
      console.log(JSON.stringify({ shot: file, route: shot.route, theme, size: sizeName, errors }));
      totalErrors += errors.length;
      await context.close();
    }
  }
}

await browser.close();
await phoneBrowser.close();

if (totalErrors > 0) {
  console.error(`FAIL: ${totalErrors} error(s) across P5-1 screenshot capture`);
  process.exit(1);
}
