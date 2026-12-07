/**
 * Real-Chromium proof for the disconnect confirm's layout (Frank, 7 Dec 2026 13:14, "this modal is still broken"), on
 * `gallery-disconnect-dialog.html`: Frank's laptop window (946×530 CSS px) and a phone (390×844), light and dark, in
 * mai's shape (`case=mai`: six long chat titles, two routing places) and a long one (`case=many`). Measures, from the
 * drawn boxes: both buttons inside the dialog's box and the screen, no row or sentence wider than the dialog's content
 * box, the dialog no wider than its own max width, each long title cut on one line with its full text on hover, and
 * the routing places in plain words with their links. Meant for a runner (`RUN_ON_IMAGE=browser`):
 *
 *   node dev-cards/gallery-disconnect-dialog.shoot.mjs http://127.0.0.1:3434 /path/to/out
 *
 * `EXPECT=0` records the facts without failing (for a before run on main's dialog).
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
const expectPass = process.env.EXPECT !== "0";
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const SIZES = [
  ["laptop", 946, 530, false],
  ["phone", 390, 844, true],
];
const CASES = ["mai", "many"];
// The runner has no Inter and its `sans-serif` is a monospace face; a proportional face is closer to what Frank sees.
const SANS = 'body, button { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }';

let failures = 0;
const fail = (tag, why) => {
  failures += 1;
  console.log(`FAIL ${tag}: ${why}`);
};

for (const theme of ["light", "dark"]) {
  for (const [name, width, height, touch] of SIZES) {
    for (const scenario of CASES) {
      const context = await browser.newContext({
        viewport: { width, height },
        hasTouch: touch,
        isMobile: touch,
        colorScheme: theme,
        deviceScaleFactor: 2,
      });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
      const tag = `${scenario}-${name}-${theme}`;
      await page.goto(`${base}/dev-cards/gallery-disconnect-dialog.html?theme=${theme}&case=${scenario}`, {
        waitUntil: "networkidle",
      });
      await page.waitForSelector("body[data-gallery-ready]");
      await page.addStyleTag({ content: SANS });
      const dialog = page.getByRole("alertdialog");
      await dialog.waitFor();
      // Wait for the chat titles to arrive and the open animation to settle.
      await page.waitForFunction(() => !document.querySelector("[data-disconnect-places]")?.textContent?.includes("New Chat"));
      await page.waitForTimeout(600);
      const facts = await page.evaluate(() => {
        const box = (el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
        };
        const dialogEl = document.querySelector("[role=alertdialog]");
        const style = getComputedStyle(dialogEl);
        const d = box(dialogEl);
        const inner = { left: d.left + parseFloat(style.paddingLeft), right: d.right - parseFloat(style.paddingRight) };
        const buttons = [...dialogEl.querySelectorAll("button")].map((b) => ({
          text: b.textContent,
          ...box(b),
        }));
        const rows = [...dialogEl.querySelectorAll("li, p, h2")];
        const widest = Math.max(...rows.map((el) => box(el).right));
        const places = [...dialogEl.querySelectorAll("[data-disconnect-places] li")].map((li) => {
          const a = li.querySelector("a, span");
          return {
            group: li.dataset.group ?? "",
            text: li.textContent,
            title: a?.getAttribute("title") ?? "",
            href: li.querySelector("a")?.getAttribute("href") ?? "",
            clipped: li.scrollWidth > li.clientWidth,
            oneLine: li.getBoundingClientRect().height <= 24,
          };
        });
        return {
          dialog: d,
          maxWidth: style.maxWidth,
          inner,
          widestRowRight: widest,
          buttons,
          places,
          bodyScrolls: (() => {
            const b = dialogEl.querySelector("[data-disconnect-body]");
            return b ? b.scrollHeight > b.clientHeight : false;
          })(),
          sideways: document.documentElement.scrollWidth - window.innerWidth,
          font: getComputedStyle(dialogEl).fontFamily,
        };
      });
      await page.screenshot({ path: path.join(out, `disconnect-${tag}.png`) });
      // Hover a long title: its full text is the link's title.
      const firstChat = dialog.locator('[data-disconnect-places] li[data-group="chats"] a').first();
      await firstChat.hover({ timeout: 3000 }).catch((error) => fail(tag, `hover: ${String(error).split("\n")[0]}`));
      console.log(JSON.stringify({ shot: tag, ...facts, errors }));

      const eps = 0.5;
      const d = facts.dialog;
      if (errors.length > 0) fail(tag, `page errors ${errors.length}`);
      if (facts.sideways > 0) fail(tag, `page scrolls sideways ${facts.sideways}px`);
      if (d.left < -eps || d.right > width + eps || d.top < -eps || d.bottom > height + eps) fail(tag, "dialog outside the screen");
      if (d.width > 512 + eps) fail(tag, `dialog ${d.width}px wider than max-w-lg`);
      for (const b of facts.buttons) {
        if (b.left < d.left - eps || b.right > d.right + eps || b.top < d.top - eps || b.bottom > d.bottom + eps) {
          fail(tag, `button "${b.text}" outside the dialog`);
        }
      }
      if (facts.buttons.length !== 2) fail(tag, `buttons ${facts.buttons.length}`);
      if (facts.widestRowRight > facts.inner.right + eps) fail(tag, `a row reaches ${facts.widestRowRight} past ${facts.inner.right}`);
      const chats = facts.places.filter((p) => p.group === "chats");
      const routing = facts.places.filter((p) => p.group === "routing");
      if (!chats.some((p) => p.clipped)) fail(tag, "no long title is cut with an ellipsis");
      if (chats.some((p) => !p.oneLine || !p.title || p.title !== p.text || !p.href.startsWith("/chat"))) {
        fail(tag, "a chat row is not one line, linked, with its full title on hover");
      }
      if (routing.length === 0) fail(tag, "no routing place named");
      const raw = facts.places.filter((p) => /^(?:1p\.json |harness agent |cron job |routing setting )/u.test(p.text));
      if (raw.length > 0) fail(tag, `raw names shown: ${raw.map((p) => p.text).join(" | ")}`);
      if (facts.places.some((p) => p.group && !p.href)) fail(tag, "a named place has no link");
      if (routing.some((p) => /routing setting|harnessPool/u.test(p.text) || !p.href.startsWith("/admin/"))) {
        fail(tag, "a routing place is raw or unlinked");
      }
      const hrefs = Object.fromEntries(routing.map((p) => [p.text, p.href]));
      if (
        scenario === "mai" &&
        (hrefs["Default model order"] !== "/admin/routing" || hrefs["Codex coding harness accounts"] !== "/admin/harnesses/codex")
      ) {
        fail(tag, `routing words and links ${JSON.stringify(hrefs)}`);
      }
      const more = facts.places.at(-1)?.text ?? "";
      if (facts.places.filter((p) => p.group).length > 6) fail(tag, "more than 6 places named");
      if (scenario === "mai" && more !== "and 2 more") fail(tag, `mai list ends "${more}"`);
      if (scenario === "many" && !/^and \d+ more$/u.test(more)) fail(tag, `many list ends "${more}"`);
      await context.close();
    }
  }
}

await browser.close();
console.log(`SHOOT-FAILURES ${failures}`);
if (failures > 0 && expectPass) process.exit(1);
