/**
 * How far the line somebody reads moves when the reply they are in is stopped (gallery-smooth-chat-runtime.ts, the
 * `stopped-` scenes), at 1280 and 390. Run vite from `ui/` first (`VITE_NO_HTTPS=1 npx vite --port 3451 --strictPort`),
 * then, from `ui/` too:
 *
 *   node dev-cards/gallery-smooth-chat-stop.mjs http://127.0.0.1:3451 <out dir> <label>
 *
 * HOLDS is 1 px at most with the line never gone. At the end of the chat the text moves up as it is written, so there it
 * is SHOWN or BLINKS: whether a line already read stays in full sight as its words are saved. `CARDS_CHROME` names another Chromium.
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const { chromium } = createRequire(path.join(process.cwd(), "package.json"))("@playwright/test");
const [, , base, out, label] = process.argv;
mkdirSync(out, { recursive: true });
const VIEWS = { 1280: { viewport: { width: 1280, height: 800 } }, 390: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } };
const CASES = [
  { name: "stopped, the words saved at once", scene: "stopped-saved", at: "reply" },
  { name: "stopped, the words saved 150 ms later", scene: "stopped-saved-later", at: "reply" },
  { name: "stopped, the words never saved", scene: "stopped-never-saved", at: "reply" },
  { name: "stopped after a step, the words saved 150 ms later", scene: "stopped-after-step", at: "reply" },
  { name: "stopped by hand in this page, the words saved 150 ms later", scene: "stopped-by-hand", at: "reply", press: true },
  { name: "stopped after a step, followed at the end", scene: "stopped-after-step", at: "end" },
  { name: "a short reply stopped after a step, followed at the end", scene: "stopped-after-step-short", at: "end", from: 2 },
  { name: "stopped, read in an older message", scene: "stopped-saved-later", at: "older" },
];
const browser = await chromium.launch(process.env.CARDS_CHROME ? { executablePath: process.env.CARDS_CHROME } : {});
const all = {};
for (const [width, options] of Object.entries(VIEWS)) for (const test of CASES) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 200)));
  await page.goto(`${base}/dev-cards/gallery-smooth-chat.html?older=12&theme=light`, { waitUntil: "load", timeout: 180_000 });
  await page.waitForSelector(".chat-thread-reveal", { timeout: 180_000 });
  if (test.noRoom) await page.addStyleTag({ content: "[data-glide-room] { display: none !important; }" });
  const seen = await page.evaluate(async ({ scene, at, press, from = 17 }) => {
    const { clock, play } = window.__smoothChat;
    const nav = await import("/src/components/assistant-ui/thread/thread-navigation.ts");
    await clock.step(180);
    const view = document.querySelector("[data-thread-spacer]").parentElement;
    let ended = false;
    void play(scene).then(() => (ended = true));
    const blocks = () => [...view.querySelectorAll("p, li")];
    const newest = () => Math.max(0, ...blocks().map((el) => Number(/^Point (\d+)\./.exec(el.textContent)?.[1] ?? 0)));
    for (let i = 0; i < 1500 && newest() < from; i += 1) await clock.step(1);
    await clock.step(40);
    const top = () => view.getBoundingClientRect().top;
    const older = () => blocks().find((el) => el.textContent.startsWith("Day 6 came to"));
    const by = at === "older" ? older().getBoundingClientRect().top - top() + 6 : -500;
    if (at !== "end") {
      view.dispatchEvent(new WheelEvent("wheel", { deltaY: by, bubbles: true }));
      view.scrollTop += by;
    }
    await clock.step(2);
    // Followed by its words: the reply may be drawn afresh as it is written down.
    // Followed at the end, a line of the reply: older messages can be in view above a short one.
    const read = blocks().find((el) => el.getBoundingClientRect().top >= top() && (at !== "end" || el.textContent.startsWith("Point "))).textContent.slice(0, 12);
    const place = () => blocks().find((el) => el.textContent.startsWith(read))?.getBoundingClientRect().top - top();
    const anchor = nav.captureThreadReaderAnchor(view);
    let held = view.querySelector(`[data-message-id="${CSS.escape(anchor.messageId)}"]`);
    for (const index of anchor.block?.path ?? []) held = held.children[index];
    const box = held.getBoundingClientRect();
    const who = { path: anchor.block?.path ?? null, tag: held.tagName, room: held.hasAttribute("data-glide-room"), body: held.hasAttribute("data-glide-body"), text: held.textContent.slice(0, 24), top: Math.round(box.top - top()), height: Math.round(box.height) };
    const words = () => blocks().find((el) => el.textContent.startsWith(read));
    const about = () => ({ id: words()?.closest("[data-message-id]")?.dataset.messageId ?? null, listsAbove: words() ? [...view.querySelectorAll(".todo-list")].filter((list) => list.compareDocumentPosition(words()) & Node.DOCUMENT_POSITION_FOLLOWING).length : null });
    const before = about(), line = words();
    const start = { newest: newest(), fromEnd: Math.round(view.scrollHeight - view.clientHeight - view.scrollTop), running: !ended };
    const places = [], tops = [];
    // The glide fades a piece by its own style; a stopped reply is a little paler for good by a class.
    let faintest = 1;
    let endedAt = null;
    for (let rest = 0; rest < 180; ) {
      // By now the whole of the scene's text is on screen.
      if (press && places.length === 260) document.querySelector('.composer-root button[aria-label^="Stop"]').click();
      places.push(place());
      for (let el = words(); el && el !== view; el = el.parentElement) faintest = Math.min(faintest, el.style.opacity === "" ? 1 : Number(el.style.opacity));
      tops.push(view.scrollTop);
      await clock.step(1);
      if (ended) { endedAt ??= places.length; rest += 1; }
      if (places.length > 4000) break;
    }
    return { ends: { before, after: about(), heldBlockKept: held.isConnected, wordsKept: line.isConnected }, read, who, start, end: newest(), endedAt, faintest, places, tops };
  }, test);
  const steps = seen.places.slice(1).map((y, i) => ({ frame: i + 1, by: +(y - seen.places[i]).toFixed(2) })).filter(({ by }) => !(Math.abs(by) < 0.01));
  const numbers = seen.places.filter(Number.isFinite);
  const up = steps.filter(({ by }) => by < 0), down = steps.filter(({ by }) => by > 0);
  const furthest = Math.max(...numbers.map((y) => Math.abs(y - numbers[0])));
  const lost = seen.places.length - numbers.length;
  const verdict = test.at === "end" ? (seen.faintest === 1 && lost === 0 ? "SHOWN" : "BLINKS") : furthest <= 1 && lost === 0 ? "HOLDS" : "MOVES";
  console.log(`${label} ${width} ${test.name}: ${verdict} furthest ${furthest.toFixed(1)} px, at the end ${(numbers.at(-1) - numbers[0]).toFixed(1)}; up ${up.length} times, down ${down.length} times; gone in ${lost} frames; faintest ${seen.faintest}`);
  console.log(`   read "${seen.read}" from ${seen.start.fromEnd} px above the end, point ${seen.start.newest} being written, ${seen.end} at the end; ${seen.places.length} frames, ended at ${seen.endedAt}`);
  console.log(`   first steps ${JSON.stringify(steps.slice(0, 6))} after the end ${JSON.stringify(steps.filter(({ frame }) => frame >= seen.endedAt - 60).slice(0, 6))}`);
  console.log(`   the end: ${JSON.stringify(seen.ends)}`);
  console.log(`   anchor ${JSON.stringify(seen.who)}${errors.length ? ` page errors ${JSON.stringify(errors.slice(0, 2))}` : ""}`);
  if (width === "1280" && test.at === "reply" && !test.noRoom) await page.screenshot({ path: path.join(out, `${label}-${test.scene}.png`) });
  all[`${width} ${test.name}`] = { ...seen, steps, errors };
  await context.close();
}
await browser.close();
writeFileSync(path.join(out, `${label}.json`), JSON.stringify(all));
