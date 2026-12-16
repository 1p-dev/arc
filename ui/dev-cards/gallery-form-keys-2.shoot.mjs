/**
 * Shots, measures and frame recordings of the form-keys-2 gallery (gallery-form-keys-2.tsx) beside the demo's form
 * (private-repo/1p/plans/ui-cards/, `section.turn#form`), at 1280 and 390 wide, light and dark:
 *
 * - the "Required" line under a held field against the demo's help line (the demo draws no error line: its help line
 *   is the type and the place a line under a field takes), with the Enter that held it and the Enter that moved on
 *   recorded frame by frame (focus, the step, each step's transform and opacity; rulings 43 and 51);
 * - Done after a submit against the demo's Done (Connect, then Done), the primary's faces sampled every frame from the
 *   Enter that submitted until well after the answer (only one face may be drawn at rest, and it says Done), and Back;
 * - an answered form's read-back against the demo's review facts.
 *
 * Run vite from `ui/` on a free port first (`VITE_NO_HTTPS=1 npx vite --port 3431 --strictPort --host 127.0.0.1`):
 *
 *   node ui/dev-cards/gallery-form-keys-2.shoot.mjs http://127.0.0.1:3431 .local/cards-shots/form-keys-2/gallery [widths] [themes]
 *
 * Writes `measure.json`, the sections as PNGs, pairs of demo and gallery, and at 1280 light a CDP screencast of the
 * Enter flow (`frames-enter/*.png`). Chrome is the keyring-free launch the repo requires (DECISIONS 34).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.argv[2] ?? "http://127.0.0.1:3431";
const OUT = path.resolve(process.argv[3] ?? ".local/cards-shots/form-keys-2/gallery");
const WIDTHS = (process.argv[4] ?? "1280,390").split(",").map(Number);
const THEMES = (process.argv[5] ?? "light,dark").split(",");
const DEMO = `file://${path.resolve(here, "../../../private-repo/1p/plans/ui-cards/details/demo/easy-cards-v2.html")}`;
const CHROME = path.join(os.homedir(), ".local/opt/google-chrome/opt/google/chrome/chrome");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs in the page: boxes, type, a text run's box, the faces of a measured button, and a per-frame recorder. */
const PROBE = () => {
  const round = (n) => Math.round(n * 100) / 100;
  const box = (r) => ({ x: round(r.left), y: round(r.top), w: round(r.width), h: round(r.height), bottom: round(r.bottom), right: round(r.right) });
  window.__box = (el) => (el ? box(el.getBoundingClientRect()) : null);
  window.__probe = (el) => {
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { text: el.textContent.trim().slice(0, 40), box: box(el.getBoundingClientRect()), fontSize: cs.fontSize, fontWeight: cs.fontWeight, lineHeight: cs.lineHeight, color: cs.color, background: cs.backgroundColor, radius: cs.borderTopLeftRadius };
  };
  window.__faces = (button) =>
    button
      ? [...button.querySelectorAll(".uc-btn-face, .face")].map((face) => {
          const inner = face.firstElementChild;
          const r = face.getBoundingClientRect();
          const i = inner?.getBoundingClientRect();
          // Drawn: some of the label shows through its 20 px window.
          const shown = i ? Math.max(0, Math.min(r.bottom, i.bottom) - Math.max(r.top, i.top)) : 0;
          return { text: face.textContent.trim(), transform: inner?.style.transform || "none", shownPx: round(shown) };
        })
      : null;
  /** Records every frame for `ms`: what `read()` returns, kept only when it changes, with its time. */
  window.__record = (read, ms) =>
    new Promise((resolve) => {
      const out = [];
      const t0 = performance.now();
      let last = "";
      const tick = () => {
        const now = read();
        const key = JSON.stringify(now);
        if (key !== last) out.push({ t: Math.round(performance.now() - t0), ...now });
        last = key;
        if (performance.now() - t0 < ms) requestAnimationFrame(tick);
        else resolve({ frames: out.length, changes: out });
      };
      tick();
    });
  /** The form's state for the recorder: the focused element, the step showing, each step's motion. */
  window.__formState = (root) => {
    const a = document.activeElement;
    return {
      focus: a?.labels?.[0]?.textContent?.trim() || a?.getAttribute("aria-label") || a?.textContent?.trim().slice(0, 20) || a?.tagName,
      inForm: Boolean(a?.closest(".uc-form")),
      step: root.querySelector(".uc-form")?.getAttribute("data-step"),
      steps: [...root.querySelectorAll(".uc-form-step")].map((s) => `${s.hidden ? "hidden" : "shown"} ${getComputedStyle(s).transform} ${getComputedStyle(s).opacity}`),
      required: [...root.querySelectorAll("[data-required-line]")].map((line) => line.closest(".uc-field")?.querySelector(".uc-field-label")?.textContent),
      // The body's height and the footer's place: a key's change takes its height in one frame, with no move.
      body: root.querySelector(".uc-measured")?.style.height,
      foot: Math.round(root.querySelector(".uc-form-foot")?.getBoundingClientRect().top ?? 0),
    };
  };
};

/** The read-back rows: each question and answer, the gap between the columns and the pitch between rows. */
const READBACK = (scope, sel) => {
  // Drawn rows only, read by the question: a field read back in a step's columns is `display: contents`, so has no box.
  const rows = [...scope.querySelectorAll(sel.row)].filter((row) => (row.querySelector(sel.q) ?? row).getBoundingClientRect().height > 0);
  const pairs = rows.map((row) => {
    const q = row.querySelector(sel.q) ?? (sel.qSelf ? row : null);
    const a = sel.aNext ? q?.nextElementSibling : row.querySelector(sel.a);
    return { q: window.__probe(q), a: window.__probe(a) };
  });
  return {
    pairs,
    columnGap: pairs[0]?.q && pairs[0]?.a ? Math.round((pairs[0].a.box.x - pairs.reduce((m, p) => Math.max(m, p.q?.box.right ?? 0), 0)) * 100) / 100 : null,
    rowPitch: pairs.length > 1 ? Math.round((pairs[1].q.box.y - pairs[0].q.box.y) * 100) / 100 : null,
  };
};

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--password-store=basic", "--no-first-run", "--disable-gpu", "--use-mock-keychain"] });
const result = { startedAt: new Date().toISOString(), base: BASE, demo: DEMO, runs: {} };

for (const theme of THEMES) {
  for (const width of WIDTHS) {
    const key = `${width}-${theme}`;
    const run = (result.runs[key] = { demo: {}, gallery: {} });

    // ── The demo's form: at rest, the review's facts, then Done ──
    const demo = await browser.newPage({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme === "dark" ? "dark" : "light" });
    await demo.goto(DEMO, { waitUntil: "networkidle" });
    await demo.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await demo.evaluate(PROBE);
    const form = demo.locator("section.turn#form");
    await form.scrollIntoViewIfNeeded();
    await sleep(500);
    run.demo.rest = await demo.evaluate(() => {
      const scope = document.querySelector("section.turn#form");
      const help = scope.querySelector(".help");
      const control = help?.parentElement?.querySelector(".segc, .input");
      const h = window.__probe(help);
      const c = window.__box(control);
      return { label: window.__probe(scope.querySelector(".field label")), help: h, controlToHelp: h && c ? Math.round((h.box.y - c.bottom) * 100) / 100 : null };
    });
    await form.screenshot({ path: path.join(OUT, `demo-rest-${key}.png`) });
    await form.locator("button", { hasText: "Continue" }).click();
    await sleep(700);
    for (const id of ["v1", "v2"]) {
      await demo.locator(`#${id}`).fill("sk_test_demo");
      await demo.locator(`#${id}`).blur();
      await sleep(300);
    }
    await form.locator("button", { hasText: "Review" }).click();
    await sleep(900);
    run.demo.review = await demo.evaluate((read) => {
      const scope = document.querySelector("section.turn#form .facts");
      return new Function("scope", "sel", `return (${read})(scope, sel)`)(scope, { row: "dt", qSelf: true, aNext: true });
    }, READBACK.toString());
    await form.screenshot({ path: path.join(OUT, `demo-review-${key}.png`) });
    await form.locator("button", { hasText: "Connect" }).click();
    await sleep(1600);
    run.demo.done = await demo.evaluate(() => {
      const scope = document.querySelector("section.turn#form");
      const done = scope.querySelector(".btn.primary.done");
      const back = [...scope.querySelectorAll(".form-foot .btn")].find((b) => b.textContent.includes("Back"));
      return { done: window.__probe(done), tick: window.__box(done?.querySelector("svg")), faces: window.__faces(done), back: back ? { ...window.__probe(back), disabled: back.disabled } : null };
    });
    await form.screenshot({ path: path.join(OUT, `demo-done-${key}.png`) });
    await demo.close();

    // ── The gallery ──
    const page = await browser.newPage({ viewport: { width, height: 1000 }, deviceScaleFactor: 1, colorScheme: theme === "dark" ? "dark" : "light" });
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error).slice(0, 300)));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text().slice(0, 300)));
    page.on("response", (response) => response.status() >= 400 && errors.push(`${response.status()} ${response.url()}`));
    await page.goto(`${BASE}/dev-cards/gallery-form-keys-2.html?theme=${theme}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('body[data-gallery-ready="true"]', { timeout: 30000 });
    await page.waitForSelector('[data-section="answered-fields"] .uc-field-answer', { timeout: 30000 });
    await page.evaluate(PROBE);
    await sleep(500);
    const section = (id) => page.locator(`[data-section="${id}"]`);
    const mountOf = (id) => `[data-section="${id}"] [data-ui-cards="mount"]`;

    // Required: Enter on the empty account name is held there, and the field says so.
    await section("required").scrollIntoViewIfNeeded();
    const account = page.locator(`${mountOf("required")} input`).first();
    await account.click();
    const screencast = width === 1280 && theme === "light" ? await page.context().newCDPSession(page) : null;
    let shot = 0;
    if (screencast) {
      mkdirSync(path.join(OUT, "frames-enter"), { recursive: true });
      screencast.on("Page.screencastFrame", async ({ data, sessionId, metadata }) => {
        writeFileSync(path.join(OUT, "frames-enter", `${String(shot++).padStart(3, "0")}-${Math.round(metadata.timestamp * 1000) % 100000}.png`), Buffer.from(data, "base64"));
        await screencast.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
      });
      await screencast.send("Page.startScreencast", { format: "png", everyNthFrame: 1 });
    }
    const recordHeld = page.evaluate((sel) => window.__record(() => window.__formState(document.querySelector(sel)), 600), mountOf("required"));
    await page.keyboard.press("Enter");
    run.gallery.enterHeld = await recordHeld;
    run.gallery.required = await page.evaluate((sel) => {
      const scope = document.querySelector(sel);
      const line = scope.querySelector("[data-required-line]");
      const input = line?.closest(".uc-field")?.querySelector("input");
      const l = window.__probe(line);
      const c = window.__box(input);
      return { line: l, icon: window.__box(line?.querySelector("svg")), controlToLine: l && c ? Math.round((l.box.y - c.bottom) * 100) / 100 : null, invalid: input?.getAttribute("aria-invalid"), describedBy: input?.getAttribute("aria-describedby") };
    }, mountOf("required"));
    await section("required").screenshot({ path: path.join(OUT, `gallery-required-${key}.png`) });
    // Filled, Enter moves on at once: focus in the next field in the same frame, no slide.
    await page.keyboard.type("Crumb & Kettle");
    const recordMove = page.evaluate((sel) => window.__record(() => window.__formState(document.querySelector(sel)), 700), mountOf("required"));
    await page.keyboard.press("Enter");
    run.gallery.enterMoved = await recordMove;
    if (screencast) {
      await sleep(200);
      await screencast.send("Page.stopScreencast");
      run.gallery.screencastFrames = shot;
    }
    await section("required").screenshot({ path: path.join(OUT, `gallery-required-moved-${key}.png`) });

    // Done: Enter through the form and submit with Enter, the primary's faces and Back sampled every frame.
    await section("done").scrollIntoViewIfNeeded();
    await page.locator(`${mountOf("done")} input`).first().click();
    await page.keyboard.press("Enter");
    await sleep(100);
    await page.keyboard.type("sk_test_gallery");
    const recordDone = page.evaluate(
      (sel) =>
        window.__record(() => {
          const scope = document.querySelector(sel);
          const primary = scope.querySelector('.uc-form-foot [data-variant="primary"]');
          const back = [...scope.querySelectorAll(".uc-form-foot .uc-btn")].find((b) => b.textContent.includes("Back"));
          return {
            state: scope.getAttribute("data-state"),
            busy: primary?.getAttribute("aria-busy") ?? null,
            done: primary?.getAttribute("data-done") ?? null,
            faces: window.__faces(primary),
            width: primary?.style.width,
            back: back ? `${back.hasAttribute("data-leaving") ? "leaving" : "drawn"} ${getComputedStyle(back).opacity} ${getComputedStyle(back).visibility}` : "gone",
          };
        }, 2200),
      mountOf("done"),
    );
    await page.keyboard.press("Enter");
    run.gallery.doneFrames = await recordDone;
    run.gallery.done = await page.evaluate((sel) => {
      const scope = document.querySelector(sel);
      const done = scope.querySelector('.uc-form-foot [data-done="true"]');
      return { done: window.__probe(done), tick: window.__box(done?.querySelector("svg")), faces: window.__faces(done), buttons: [...scope.querySelectorAll(".uc-form-foot button")].map((b) => b.textContent.trim()) };
    }, mountOf("done"));
    await section("done").screenshot({ path: path.join(OUT, `gallery-done-${key}.png`) });

    // The read-backs.
    for (const id of ["answered", "answered-fields"]) {
      await section(id).scrollIntoViewIfNeeded();
      await sleep(200);
      run.gallery[id] = await page.evaluate(
        ({ sel, read }) => new Function("scope", "s", `return (${read})(scope, s)`)(document.querySelector(sel), { row: '.uc-field[data-answered]', q: ".uc-field-label", a: ".uc-field-answer" }),
        { sel: mountOf(id), read: READBACK.toString() },
      );
      await section(id).screenshot({ path: path.join(OUT, `gallery-${id}-${key}.png`) });
    }
    run.gallery.diagnostics = await page.locator('[data-ui-cards="diagnostics"], [role="alert"]').count();
    run.gallery.scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    run.errors = errors;
    await page.close();
  }
}

// Pairs: the demo's form beside the gallery's, at each width and theme.
const PAIRS = [
  ["rest", "required"],
  ["done", "done"],
  ["review", "answered"],
  ["review", "answered-fields"],
];
const pairPage = await browser.newPage({ viewport: { width: 3000, height: 2600 }, deviceScaleFactor: 1 });
const uri = (file) => `data:image/png;base64,${readFileSync(file).toString("base64")}`;
for (const key of Object.keys(result.runs)) {
  for (const [demoId, galleryId] of PAIRS) {
    const left = path.join(OUT, `demo-${demoId}-${key}.png`);
    const right = path.join(OUT, `gallery-${galleryId}-${key}.png`);
    const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#e9e9ee;font:600 13px Inter,system-ui,sans-serif;color:#333}.w{display:inline-flex;gap:16px;padding:16px;align-items:flex-start}.c{background:#fff;padding:10px;border-radius:8px}.c p{margin:0 0 8px}img{display:block;max-width:none}</style><div class="w"><div class="c"><p>demo · ${demoId} · ${key}</p><img src="${uri(left)}"></div><div class="c"><p>gallery · ${galleryId} · ${key}</p><img src="${uri(right)}"></div></div>`;
    await pairPage.setContent(html);
    await sleep(150);
    await pairPage.locator(".w").screenshot({ path: path.join(OUT, `pair-${galleryId}-${key}.png`) });
  }
}
await browser.close();
result.endedAt = new Date().toISOString();
writeFileSync(path.join(OUT, "measure.json"), JSON.stringify(result, null, 1));
console.log(JSON.stringify(Object.fromEntries(Object.entries(result.runs).map(([key, run]) => [key, { errors: run.errors?.length ?? 0, diagnostics: run.gallery?.diagnostics, scrollWidth: run.gallery?.scrollWidth }]))));
