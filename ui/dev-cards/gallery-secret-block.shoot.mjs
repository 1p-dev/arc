/**
 * Shots of the secret-block gallery (gallery-secret-block.tsx) at 1280 and 390 wide, light and dark, with the long
 * vault field driven as a person would drive it: a throwaway RSA key generated here at run time and pasted (a real
 * ClipboardEvent carrying a DataTransfer), a file that is not text chosen, and a key pasted and sent. After each step
 * the page is searched for the key: its markup, every attribute and every control's value, for the whole key, the key
 * with its line breaks dropped, and each line of its body. The page's captureSecret records only the size of what it
 * was handed, which must be the key's, byte for byte and line for line.
 *
 * Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3433 --strictPort --host 127.0.0.1`):
 *
 *   node ui/dev-cards/gallery-secret-block.shoot.mjs http://127.0.0.1:3433 .local/cards-shots/secret-block [widths] [themes]
 *
 * Writes one PNG per section, width and theme, a full page per width and theme, and `checks.json`. Chrome is the
 * keyring-free launch the repo requires (DECISIONS 34).
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const BASE = process.argv[2] ?? "http://127.0.0.1:3433";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/secret-block");
const WIDTHS = (process.argv[4] ?? "1280,390").split(",").map(Number);
const THEMES = (process.argv[5] ?? "light,dark").split(",");
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(OUT, { recursive: true });

// A throwaway key for this run alone; it lives in this process and the page, and nowhere else.
const KEY = String(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }));
const BODY_LINES = KEY.split("\n").filter((line) => line.length >= 16 && !line.startsWith("-----"));

/** Runs in the page: is any of the key on it? */
const LEAKS = ({ key, lines }) => {
  const parts = [document.documentElement.outerHTML];
  for (const el of document.querySelectorAll("*")) {
    for (const attr of el.attributes) parts.push(attr.value);
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) parts.push(el.value);
  }
  const seen = parts.join("\n");
  return [key, key.replace(/\n/g, ""), ...lines].filter((part) => seen.includes(part)).length;
};

/** Runs in the page: a paste as the browser delivers one, onto the section's paste target. */
const PASTE = ({ section, text }) => {
  const target = document.querySelector(`[data-section="${section}"] textarea`);
  const data = new DataTransfer();
  data.setData("text/plain", text);
  return target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
};

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const checks = [];
try {
  for (const width of WIDTHS) {
    for (const theme of THEMES) {
      const page = await browser.newPage({ viewport: { width, height: 1000 }, deviceScaleFactor: 2, colorScheme: theme === "dark" ? "dark" : "light" });
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      await page.goto(`${BASE}/dev-cards/gallery-secret-block.html?theme=${theme}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 30000 });
      await page.waitForSelector('[data-section="empty"] textarea', { timeout: 30000 });
      const at = `${width}-${theme}`;
      const check = { at, errors };

      // held: paste the key; the field shows its summary only.
      check.pasteCancelled = !(await page.evaluate(PASTE, { section: "held", text: KEY }));
      await page.waitForSelector('[data-section="held"] .uc-vault-held');
      check.heldSummary = await page.textContent('[data-section="held"] .uc-vault-held-text');
      check.heldLeaks = await page.evaluate(LEAKS, { key: KEY, lines: BODY_LINES });

      // refused: a file that is not text.
      await page.setInputFiles('[data-section="refused"] input[type="file"]', { name: "key.der", mimeType: "application/octet-stream", buffer: Buffer.concat([Buffer.from([0x30, 0x82, 0xff, 0xfe]), randomBytes(600)]) });
      await page.waitForSelector('[data-section="refused"] [role="alert"]');
      check.refusal = await page.textContent('[data-section="refused"] [role="alert"]');

      // stored: paste and send; the page's captureSecret took the key whole, and the card answered.
      await page.evaluate(PASTE, { section: "stored", text: KEY });
      await page.waitForSelector('[data-section="stored"] .uc-vault-held');
      await page.click('[data-section="stored"] button:has-text("Save to Vault")');
      await page.waitForSelector('[data-section="stored"] [data-ui-cards="mount"][data-state="answered"]', { timeout: 10000 });
      await page.waitForTimeout(400);
      check.captured = await page.evaluate(() => window.__captured);
      check.expected = { bytes: Buffer.byteLength(KEY, "utf8"), lines: KEY.split("\n").length };
      check.storedLeaks = await page.evaluate(LEAKS, { key: KEY, lines: BODY_LINES });
      check.answeredReadBack = await page.textContent('[data-section="answered"] .uc-field-answer:has(.uc-secret)');
      check.lockedTarget = await page.evaluate(() => ({
        disabled: document.querySelector('[data-section="locked"] textarea')?.disabled,
        line: document.querySelector('[data-section="locked"] .uc-vault-head')?.textContent,
      }));
      check.placeHeld = await page.evaluate(() => {
        const block = document.querySelector('[data-section="empty"] .uc-vault-block');
        return block ? Math.round(block.getBoundingClientRect().height) : null;
      });

      for (const section of ["empty", "held", "refused", "stored", "answered", "locked"]) {
        await page.locator(`[data-section="${section}"]`).screenshot({ path: path.join(OUT, `${section}-${at}.png`) });
      }
      await page.screenshot({ path: path.join(OUT, `page-${at}.png`), fullPage: true });
      checks.push(check);
      await page.close();
    }
  }
} finally {
  await browser.close();
}
writeFileSync(path.join(OUT, "checks.json"), `${JSON.stringify(checks, null, 2)}\n`);
const failed = checks.filter(
  (c) =>
    c.errors.length > 0 ||
    !c.pasteCancelled ||
    c.heldLeaks !== 0 ||
    c.storedLeaks !== 0 ||
    !/^PRIVATE KEY · 28 lines · [\d,.]+ characters$/.test(c.heldSummary ?? "") ||
    !/not text/.test(c.refusal ?? "") ||
    c.captured?.length !== 1 ||
    c.captured[0].bytes !== c.expected.bytes ||
    c.captured[0].lines !== c.expected.lines ||
    c.answeredReadBack !== "Saved to vault" ||
    c.lockedTarget.disabled !== true,
);
console.log(JSON.stringify(checks.map(({ at, heldSummary, refusal, captured, expected, heldLeaks, storedLeaks, answeredReadBack, placeHeld, errors }) => ({ at, heldSummary, refusal, captured, expected, heldLeaks, storedLeaks, answeredReadBack, placeHeld, errors })), null, 1));
console.log(failed.length ? `FAILED: ${failed.map((c) => c.at).join(", ")}` : "all checks passed");
process.exit(failed.length ? 1 : 0);
