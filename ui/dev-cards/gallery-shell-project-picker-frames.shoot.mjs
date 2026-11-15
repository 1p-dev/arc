/**
 * Films the sidebar's project picker frame by frame as it opens and as its New project footer is pressed, on the
 * desktop column of the shell gallery (gallery-shell.html, the real Sidebar and ProjectSelector). Frank (2026-11-15):
 * "when i click new project, hide the sidebar contents before you start the animation of new project, because for a
 * second i see the 'new chat' half way down the sidebar".
 *
 * While the inline picker is open it fills the column and the rows below it (New chat, the nav, the chat list, the
 * person's card) are hidden; closed, the rows are back and the picker is gone. A frame with both (the picker squeezed
 * above New chat, Frank's frame) or neither (an empty column) is the bug. For each press this records the picker and
 * the rows at the end of every task that changed the page (a MutationObserver's microtask: every state the browser
 * could paint, whether or not a frame landed on it) and at every animation frame, and films the window with the
 * DevTools screencast, every compositor frame, from just before the press until the dialog has settled. The CPU is
 * throttled (FRAMES_CPU_THROTTLE, default 4) as a dev build on a busy laptop is slow, which is when the stray frame
 * stays up long enough to see. Run vite from `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-shell-project-picker-frames.shoot.mjs http://127.0.0.1:3436 /path/to/out
 *
 * It writes <out>/<press>/<nnn>-<ms>.jpg (ms from the press) and <out>/<press>.json (the recorded states), and exits 1
 * when any recorded state has the picker and the rows out of step. Meant for a runner (RUN_ON_IMAGE=browser): never
 * start vite on the dev machine.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3436";
const out = process.argv[3] ?? "shots";
const THROTTLE = Number(process.env.FRAMES_CPU_THROTTLE ?? 4);
/** How long after a press to keep filming: the dialog's 200 ms entrance, slowed by the throttle, with room to spare. */
const FILM_MS = 1500;
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: "light" });
const tab = await context.newPage();
const errors = [];
tab.on("pageerror", (error) => errors.push(String(error)));
await tab.goto(`${base}/dev-cards/gallery-shell.html?controls=0&projects=12`, { waitUntil: "load", timeout: 120_000 });
await tab.waitForSelector('[data-testid="project-selector-trigger"]', { timeout: 60_000 });
await tab.evaluate(() => document.fonts.ready);
await tab.waitForTimeout(1000);

const cdp = await context.newCDPSession(tab);
await cdp.send("Emulation.setCPUThrottlingRate", { rate: THROTTLE });
let film = null;
cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
  if (film) film.push({ data, at: metadata.timestamp * 1000 });
  void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
});

/** Starts recording the picker and the rows at every task end and every frame, until `__picker.stop()`. */
async function startRecording() {
  await tab.evaluate(() => {
    const log = [];
    const read = (when) => {
      const below = document.querySelector("[data-sidebar-below-project]");
      const rows = below ? getComputedStyle(below).display !== "none" : false;
      const newChat = document.querySelector("[data-sidebar-new-chat-row]");
      const panel = document.getElementById("project-picker-inline");
      log.push({
        when,
        at: performance.timeOrigin + performance.now(),
        picker: Boolean(panel),
        rows,
        pickerHeight: panel ? Math.round(panel.getBoundingClientRect().height) : null,
        newChatTop: rows && newChat ? Math.round(newChat.getBoundingClientRect().top) : null,
        dialog: Boolean(document.querySelector('[role="dialog"]')),
      });
    };
    const observer = new MutationObserver(() => queueMicrotask(() => read("task")));
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    let running = true;
    const tick = () => {
      if (!running) return;
      read("frame");
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    window.__picker = {
      log,
      stop: () => {
        running = false;
        observer.disconnect();
        return log;
      },
    };
  });
}

/** Presses, films and records; returns the out-of-step states. */
async function filmPress(name, press) {
  await startRecording();
  film = [];
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 70, everyNthFrame: 1 });
  await tab.waitForTimeout(300);
  const pressedAt = Date.now();
  await press();
  await tab.waitForTimeout(FILM_MS);
  await cdp.send("Page.stopScreencast");
  const frames = film;
  film = null;
  const log = await tab.evaluate(() => window.__picker.stop());

  const dir = path.join(out, name);
  mkdirSync(dir, { recursive: true });
  let kept = 0;
  for (const frame of frames) {
    const ms = Math.round(frame.at - pressedAt);
    if (ms < -100) continue;
    const label = `${String(kept).padStart(3, "0")}-${ms < 0 ? "m" : ""}${Math.abs(ms)}ms.jpg`;
    writeFileSync(path.join(dir, label), Buffer.from(frame.data, "base64"));
    kept += 1;
  }
  const states = log.map((entry) => ({ ...entry, ms: Math.round(entry.at - pressedAt) })).filter((entry) => entry.ms >= -50);
  writeFileSync(path.join(out, `${name}.json`), JSON.stringify(states, null, 2));
  const outOfStep = states.filter((entry) => entry.picker === entry.rows);
  const squeezed = outOfStep.filter((entry) => entry.picker);
  const empty = outOfStep.filter((entry) => !entry.picker);
  console.log(
    JSON.stringify({
      press: name,
      throttle: THROTTLE,
      films: kept,
      states: states.length,
      frames: states.filter((entry) => entry.when === "frame").length,
      squeezed: squeezed.length,
      squeezedFrames: squeezed.filter((entry) => entry.when === "frame").length,
      squeezedFirst: squeezed[0] ?? null,
      empty: empty.length,
      emptyFrames: empty.filter((entry) => entry.when === "frame").length,
      emptyFirst: empty[0] ?? null,
      last: states.at(-1) ?? null,
    }),
  );
  return outOfStep.map((entry) => `${name}: at ${entry.ms} ms (${entry.when}) the picker is ${entry.picker ? "drawn" : "gone"} and the rows are ${entry.rows ? "drawn" : "hidden"}`);
}

const failures = [];
failures.push(
  ...(await filmPress("1-open", () => tab.locator('[data-testid="project-selector-trigger"]').click())),
);
await tab.waitForTimeout(500);
failures.push(
  ...(await filmPress("2-new-project", () =>
    tab.getByTestId("project-picker-footer").getByRole("button", { name: "New project" }).click(),
  )),
);
if (!(await tab.getByRole("dialog").isVisible())) failures.push("New project did not open its dialog");
if (errors.length > 0) failures.push(`page errors: ${errors.join(" | ")}`);

await context.close();
await browser.close();
if (failures.length > 0) {
  console.log(`FAILED (${failures.length})\n${failures.slice(0, 20).join("\n")}`);
  process.exit(1);
}
console.log("all checks passed: no frame or task end has the picker and the rows out of step");
