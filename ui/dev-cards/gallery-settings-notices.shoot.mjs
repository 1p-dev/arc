/**
 * Shoots the settings notices gallery (gallery-settings-notices.tsx), light and dark: four notices as the transcript
 * holds them, and as the chat draws them. Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3431 --strictPort`), then, from `ui/`:
 *
 *   node dev-cards/gallery-settings-notices.shoot.mjs http://127.0.0.1:3431 ../.local/notice-shots
 *
 * It prints, for each theme, how many notice lines each panel draws (four and one).
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3431";
const out = path.resolve(process.argv[3] ?? "notice-shots");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
try {
  for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width: 1180, height: 420 }, deviceScaleFactor: 2 });
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        await page.goto(`${base}/dev-cards/gallery-settings-notices.html?theme=${theme}`, { waitUntil: "load", timeout: 60_000 });
        break;
      } catch (error) {
        if (attempt === 29) throw error;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    await page.waitForSelector("[data-panel]", { timeout: 60_000 });
    await page.waitForTimeout(500);
    const counts = await page.evaluate(() =>
      Object.fromEntries(
        Array.from(document.querySelectorAll("[data-panel]")).map((panel) => [
          panel.getAttribute("data-panel"),
          panel.querySelectorAll('[data-testid="system-event-lines"] > div').length,
        ]),
      ),
    );
    console.log(`NOTICE_COUNTS ${theme} ${JSON.stringify(counts)}`);
    await page.screenshot({ path: path.join(out, `settings-notices-${theme}.png`) });
    await page.close();
  }
} finally {
  await browser.close();
}
