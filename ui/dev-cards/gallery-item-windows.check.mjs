/**
 * Whether a card and a to-do list in a window of their own work in real browsers, where jsdom can say nothing: a new
 * window starts with a copy of its opener's session storage, and Web Locks and a BroadcastChannel join the pages. And
 * whether a heading held to two lines keeps clear of a long word in an answered card's tag, at a phone's width.
 *
 * From `ui/`, after `npm ci` and `npx playwright install chromium firefox webkit`:
 *
 *   node dev-cards/gallery-item-windows.check.mjs <out-dir> [chromium] [firefox] [webkit]
 *   node dev-cards/gallery-item-windows.check.mjs serve
 *
 * The first runs the named browsers, or all three, over a dev server of its own on 127.0.0.1, which counts as a secure
 * page. It prints PASS, FAIL or NOT RUN for each case and exits 0 only when every case passed; pictures go to <out-dir>.
 * A SEEN line is something to read, not a case. An error a page threw is printed and does not fail a case by itself. The second only serves the pages, for a browser
 * that is not one of the three: open the address it prints.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as playwright from "@playwright/test";
import { createServer } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const ui = path.resolve(here, "..");
const GALLERY = "/dev-cards/gallery-item-windows.html";
const ENGINES = ["chromium", "firefox", "webkit"];
// Kept in step with gallery-item-windows-runtime.ts.
const UI_ID = "ui_marketstallcardaaaaa";
const HEADED_ID = "ui_heldheadingcardaaaaa";
const CARD = `card:${UI_ID}`;
const TODO = "todo:";
const FIELD = "Name on the sign";
/** How long a reload may leave an item without its window (item-windows.ts), and room for a slow machine. */
const SOON = 15_000;

const [first, ...rest] = process.argv.slice(2);
const engines = rest.length > 0 ? rest : ENGINES;
if (!first || engines.some((engine) => !ENGINES.includes(engine))) {
  console.error(`usage: gallery-item-windows.check.mjs <out-dir> [${ENGINES.join("] [")}]\n       gallery-item-windows.check.mjs serve`);
  process.exit(2);
}

// ---- the pages -----------------------------------------------------------------------------------------------------

/** The gallery at an item's window address too, and nothing of these pages goes on to a runtime on this machine. */
const pages = {
  name: "item-windows-pages",
  configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
      if (pathname.startsWith("/__avatars__/")) {
        response.setHeader("Content-Type", "image/svg+xml");
        response.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="#cbd5e1"/></svg>');
      } else if (/^\/(api|gateway|__\w+__)\//.test(pathname)) {
        response.statusCode = 404;
        response.end();
      } else if (pathname.startsWith("/items/window/")) {
        const html = readFileSync(path.join(ui, GALLERY), "utf8");
        server.transformIndexHtml(GALLERY, html).then((page) => {
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.end(page);
        }, next);
      } else next();
    });
  },
};

process.env.VITE_NO_HTTPS = "1";
const server = await createServer({
  root: ui,
  configFile: path.join(ui, "vite.config.ts"),
  // Its own, so that a dev server beside it keeps the packages it has prepared.
  cacheDir: path.join(ui, "node_modules/.vite-item-windows"),
  logLevel: "warn",
  optimizeDeps: { entries: [GALLERY.slice(1)] },
  server: { host: "127.0.0.1", port: 3497, strictPort: false },
  plugins: [pages],
});
await server.listen();
const base = `http://127.0.0.1:${server.httpServer.address().port}`;
if (first === "serve") {
  console.log(`Open ${base}${GALLERY}\nCtrl+C ends it.`);
  await new Promise(() => undefined);
}

const out = path.resolve(first);
mkdirSync(out, { recursive: true });

// ---- the parts of the pages ----------------------------------------------------------------------------------------

const field = (page) => page.getByRole("textbox", { name: FIELD }).first();
const list = (page) => page.getByText("Load the van").first();
const line = (page, key) => page.locator(`[data-item-line="${key}"]`).first();
const icon = (page, key) => page.locator(`[data-item-place-icon="${key}"]`).first();
const seen = (part) => part.waitFor({ state: "visible", timeout: SOON });
const gone = (part) => part.waitFor({ state: "detached", timeout: SOON });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(holds, words) {
  if (!holds) throw new Error(words);
}

/** What this page's own session storage keeps of the typing in the card. */
const kept = (page) => page.evaluate((id) => Object.entries(sessionStorage).filter(([key]) => key.startsWith(`uc-draft:${id}:`)).map(([, value]) => value).join(), UI_ID);

async function until(holds, words) {
  const end = Date.now() + SOON;
  while (!(await holds())) {
    check(Date.now() < end, words);
    await sleep(50);
  }
}

async function type(page, words) {
  await field(page).fill(words);
  await until(async () => (await kept(page)).includes(words), `"${words}" was typed and not kept on the page it was typed on`);
}

const holdsWords = async (page, words, where) => {
  await seen(field(page));
  await until(async () => (await field(page).inputValue()) === words, `${where} does not have "${words}" in the field`);
};

async function chat(context) {
  const page = await context.newPage();
  await page.goto(`${base}${GALLERY}`, { waitUntil: "load", timeout: 120_000 });
  return page;
}

/** The person moves an item into its own window, through the icon's menu. */
async function toWindow(page, key) {
  await icon(page, key).click();
  const opening = page.waitForEvent("popup", { timeout: SOON });
  await page.locator('[data-item-place="window"]').click();
  return opening;
}

// ---- the cases -----------------------------------------------------------------------------------------------------

const results = [];

/** A run of cases in one browser context, each going on from the one before it: after a failure the rest are not run. */
async function run(browser, engine, name, cases, viewport = { width: 1280, height: 860 }) {
  const context = await browser.newContext({ viewport });
  context.setDefaultTimeout(SOON);
  context.on("page", (page) => page.on("pageerror", (error) => console.log(`  page error, ${engine}, ${name}: ${String(error).slice(0, 300)}`)));
  const shot = (page, as) => page.screenshot({ path: path.join(out, `${engine}-${as}.png`) });
  let failed = false;
  for (const [title, test] of cases({ context, shot, engine })) {
    let outcome = "NOT RUN";
    let detail = "";
    if (!failed) {
      try {
        detail = (await test()) ?? "";
        outcome = "PASS";
      } catch (error) {
        failed = true;
        outcome = "FAIL";
        detail = String(error?.message ?? error).split("\n")[0];
        for (const [index, page] of context.pages().entries()) await shot(page, `failed-${name}-${index + 1}`).catch(() => undefined);
      }
    }
    results.push({ engine, outcome });
    console.log(`${outcome} ${engine}: ${title}${detail ? ` (${detail})` : ""}`);
  }
  await context.close();
}

function cardAndItsWindow({ context, shot }) {
  let page;
  let other;
  let popup;
  return [
    ["what was typed into the card in the chat is in its new window", async () => {
      page = await chat(context);
      await type(page, "The corner shop");
      popup = await toWindow(page, CARD);
      await seen(field(popup));
      check((await kept(popup)).includes("The corner shop"), "the browser did not copy the session storage to the new window");
      await holdsWords(popup, "The corner shop", "the window");
      await shot(popup, "1-window");
    }],
    ["the chat keeps a line for the card, with Bring back", async () => {
      await seen(line(page, CARD));
      await gone(field(page));
      const words = await line(page, CARD).innerText();
      check(/is in its own window/.test(words) && /Bring back/.test(words), `the line says "${words}"`);
      await shot(page, "1-chat");
    }],
    ["the window tells the runtime that it shows one item and is not the chat", async () => {
      const subscribed = (at) => at.evaluate(() => window.__itemWindows.calls.filter(({ method }) => method === "sessions.messages.subscribe").map(({ params }) => params.itemWindow === true));
      const [ofWindow, ofChat] = [await subscribed(popup), await subscribed(page)];
      check(ofWindow.length > 0 && ofWindow.every(Boolean), `the window subscribed with ${JSON.stringify(ofWindow)}`);
      check(ofChat.length > 0 && !ofChat.some(Boolean), `the chat subscribed with ${JSON.stringify(ofChat)}`);
    }],
    ["the chat opened on a second page has the line too", async () => {
      other = await chat(context);
      await seen(line(other, CARD));
    }],
    ["a second window of the card says that it is open in another", async () => {
      const second = await context.newPage();
      await second.goto(popup.url(), { waitUntil: "load" });
      await seen(second.getByText("This is already open in another window"));
      await second.close();
      check(await line(page, CARD).isVisible(), "the line has gone from the chat");
    }],
    ["the window loaded again keeps the card, its words and the line in the chat", async () => {
      await type(popup, "The corner shop, est. 1987");
      await page.evaluate((key) => {
        window.__lineLost = false;
        new MutationObserver(() => {
          if (!document.querySelector(`[data-item-line="${key}"]`)) window.__lineLost = true;
        }).observe(document.body, { childList: true, subtree: true });
      }, CARD);
      await popup.reload({ waitUntil: "load" });
      await holdsWords(popup, "The corner shop, est. 1987", "the window loaded again");
      // Past the second after which a chat page takes a window for gone.
      await sleep(2500);
      check(!(await page.evaluate(() => window.__lineLost)), "the line left the chat while the window was loading again");
      check(await line(page, CARD).isVisible(), "the line has gone from the chat");
    }],
    ["Bring back closes the window, and both pages have the card with the words typed there", async () => {
      await type(popup, "The corner shop and bakery");
      const closed = popup.isClosed() ? null : popup.waitForEvent("close", { timeout: SOON });
      await line(page, CARD).getByRole("button", { name: "Bring back" }).click();
      await closed;
      await holdsWords(page, "The corner shop and bakery", "the chat");
      await gone(line(page, CARD));
      await holdsWords(other, "The corner shop and bakery", "the chat on the second page");
      await shot(page, "2-brought-back");
    }],
  ];
}

function windowClosed({ context }) {
  let page;
  return [
    ["a window the person closes gives the card back, with the words typed there", async () => {
      page = await chat(context);
      await seen(field(page));
      const popup = await toWindow(page, CARD);
      await seen(field(popup));
      await seen(line(page, CARD));
      await type(popup, "By the fountain");
      // A person's hand is no quicker than this from the last key to the window's cross.
      await sleep(300);
      const at = Date.now();
      await popup.close();
      await holdsWords(page, "By the fountain", "the chat");
      await gone(line(page, CARD));
      return `back after ${Date.now() - at} ms`;
    }],
    ["the same card can go to a window again, with those words", async () => {
      const popup = await toWindow(page, CARD);
      await holdsWords(popup, "By the fountain", "the second window");
      await seen(line(page, CARD));
    }],
  ];
}

function listAndItsWindow({ context, shot }) {
  let page;
  let popup;
  return [
    ["a to-do list goes to its window, and its line stands where it was", async () => {
      page = await chat(context);
      await seen(list(page));
      popup = await toWindow(page, TODO);
      await seen(list(popup));
      await seen(line(page, TODO));
      await gone(list(page));
      check(new URL(popup.url()).searchParams.get("from") === "call-todo-1", `the window is at ${popup.url()}`);
      const between = await page.evaluate((key) => {
        const at = (words) => [...document.querySelectorAll("p")].find((part) => part.textContent?.trim() === words)?.getBoundingClientRect().top ?? NaN;
        const top = document.querySelector(`[data-item-line="${key}"]`).getBoundingClientRect().top;
        return at("Here is the list.") < top && top < at("The van is next.");
      }, TODO);
      check(between, "the line does not stand between the words before and after the list");
      await shot(popup, "3-list-window");
      await shot(page, "3-list-chat");
    }],
    ["Bring back closes the list's window and the chat has the list", async () => {
      const closed = popup.waitForEvent("close", { timeout: SOON });
      await line(page, TODO).getByRole("button", { name: "Bring back" }).click();
      await closed;
      await seen(list(page));
      await gone(line(page, TODO));
    }],
  ];
}

function signedOut({ context }) {
  return [
    ["a sign-out on one page makes the browser's other pages forget what was typed into cards", async () => {
      const page = await chat(context);
      const other = await chat(context);
      await type(page, "Typed here");
      await type(other, "Typed there");
      await page.evaluate(() => window.__itemWindows.signOut());
      await until(async () => (await kept(other)) === "", "the other page still keeps what was typed");
    }],
  ];
}

/**
 * How far the heading's first line ends before the tag, and how far down it starts: a room that is a block of its own
 * instead of a float pushes it down.
 */
const headingBesideTag = (page) =>
  page.evaluate((id) => {
    const card = document.querySelector(`[data-ui-id="${id}"]`);
    const heading = card.querySelector('.uc-text[data-clamp="true"]');
    const box = heading.getBoundingClientRect();
    const tag = card.querySelector(":scope > .uc-answered").getBoundingClientRect();
    const words = document.createRange();
    words.selectNodeContents(heading);
    const lines = [...words.getClientRects()].filter((part) => part.width > 0 && part.top < box.bottom - 2);
    const beside = lines.filter((part) => part.bottom > tag.top + 2 && part.top < tag.bottom - 2);
    return {
      display: getComputedStyle(heading).display,
      gap: beside.length > 0 ? Math.round(tag.left - Math.max(...beside.map((part) => part.right))) : null,
      down: Math.round(Math.min(...lines.map((part) => part.top)) - box.top),
    };
  }, HEADED_ID);
const keepsClear = ({ gap, down }) => (gap === null || gap >= 8) && down <= 6;
const inWords = ({ display, gap, down }) => `${gap === null ? "nothing beside the tag" : `${gap} px before the tag`}, first line ${down} px down, box ${display}`;

function headingAndTag({ context, shot, engine }) {
  return [
    ["at 390, a heading held to two lines keeps clear of a long word in the tag", async () => {
      const page = await chat(context);
      const card = page.locator(`[data-ui-id="${HEADED_ID}"]`).first();
      await seen(card.getByText("Review requested").first());
      check((await card.getAttribute("data-tag-long")) !== null, "the card is not marked as one with a long word");
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await card.scrollIntoViewIfNeeded();
      await sleep(1000);
      const shipped = await headingBesideTag(page);
      await shot(page, "4-heading-as-it-is");
      // What the padding stands in for: the heading's room as a float, as a heading with no line limit has it.
      const long = '.ui-card.uc-mount[data-tag-long] .uc-text[data-clamp="true"]';
      await page.addStyleTag({ content: `${long} { padding-inline-end: 0 !important; } ${long}::before { content: "" !important; }` });
      await sleep(300);
      const floated = await headingBesideTag(page);
      await shot(page, "4-heading-with-a-float");
      console.log(`SEEN ${engine}: with a float instead of the padding the heading ${keepsClear(floated) ? "KEEPS CLEAR" : "DOES NOT KEEP CLEAR"} (${inWords(floated)})`);
      check(keepsClear(shipped), inWords(shipped));
      return inWords(shipped);
    }],
  ];
}

// ---- the browsers --------------------------------------------------------------------------------------------------

/** Both pages once, unseen: the dev server prepares what they load, and may load them again when it finds more. */
async function warmUp(browser) {
  const context = await browser.newContext();
  for (let round = 1; ; round += 1) {
    let page;
    try {
      page = await chat(context);
      await field(page).waitFor({ state: "visible", timeout: 120_000 });
      await page.goto(`${base}/items/window/card/${UI_ID}?chat=${encodeURIComponent("agent:main:chat-2")}`, { waitUntil: "load", timeout: 120_000 });
      await field(page).waitFor({ state: "visible", timeout: 120_000 });
      await sleep(2000);
      if (round >= 2) break;
    } catch (error) {
      if (round >= 4) throw error;
    } finally {
      // Its window's hold goes with it, or the next round would find the card's line in the chat.
      await page?.close();
    }
  }
  await context.close();
}

for (const engine of engines) {
  let browser;
  try {
    browser = await playwright[engine].launch();
    console.log(`\n${engine} ${browser.version()}`);
    await warmUp(browser);
    await run(browser, engine, "card", cardAndItsWindow);
    await run(browser, engine, "closed", windowClosed);
    await run(browser, engine, "list", listAndItsWindow);
    await run(browser, engine, "signed-out", signedOut);
    await run(browser, engine, "heading", headingAndTag, { width: 390, height: 844 });
  } catch (error) {
    results.push({ engine, outcome: "FAIL" });
    console.log(`FAIL ${engine}: the browser or the pages did not start (${String(error?.message ?? error).split("\n")[0]})`);
  } finally {
    await browser?.close();
  }
}
await server.close();

console.log("");
for (const engine of engines) {
  const of = results.filter((result) => result.engine === engine);
  console.log(`${engine}: ${of.filter(({ outcome }) => outcome === "PASS").length} of ${of.length} passed`);
}
console.log(`Pictures: ${out}`);
process.exit(results.every(({ outcome }) => outcome === "PASS") ? 0 : 1);
