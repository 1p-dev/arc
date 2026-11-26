/**
 * Proof in a real Chromium that the branch's own components show Arc's app `arc-live` where it may be shown, and do
 * what the operator ruled (23 Nov 2026): in a side panel tab beside a chat, in a window of its own, moved from the one
 * to the other by the pop-out; the four opens (`{ t: "open", kind: chat|session|agent|job, ref, draft? }`) opened, and
 * refused for a crafted key, a window message, a trashed chat, another project's chat, an agent not on the list, a job
 * `job.get` does not find, and a flood of opens (one at a time); a link (`kind: "link"`, A-1126-29) opening its https
 * page in a new tab with no opener and no referrer, and an http or javascript: one opening nothing; Arc's theme reaching
 * the frame; and the frame never reloaded or resized under the person's input while it updates live or the theme
 * changes.
 *
 * The page is `gallery-app-places.html` (the real PanelHost, AppTabBody, AppWindowPage, AppView and everything under
 * them, over a stand-in for the page's own gateway). This script plays the runtime: it serves the app's files and the
 * SDK under the frame address the page was minted (`/__files__/app_<id>/`), with the head the runtime writes
 * (`runtime/src/apps/app-head.ts`) and the headers of `runtime/src/apps/app-csp.ts`, read from that file; it answers
 * the app's own gateway socket (the challenge, the credential-only connect, and `arc.tree`, `arc.waiting` and
 * `journal.query` over the sample arc of `arc-live-sample.js`); and it serves the gallery at the app window's real
 * address, so the pop-out opens a real window at its real route. Run vite from `ui/` on a free port, then:
 *
 *   VITE_NO_HTTPS=1 npx vite --port 3478 --strictPort --host 127.0.0.1
 *   GALLERY_BASE_URL=http://127.0.0.1:3478 node dev-cards/gallery-app-places.shoot.mjs /path/to/out
 *
 * It prints PASS or FAIL for each case, then every console error and page error, and exits non-zero on any failure or
 * error. Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const base = (process.env.GALLERY_BASE_URL ?? "http://127.0.0.1:3478").replace(/\/+$/, "");
const out = path.resolve(process.argv[2] ?? "app-places-shots");
mkdirSync(out, { recursive: true });
const read = (file) => readFileSync(path.resolve(here, file), "utf8");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const appDir = path.resolve(here, "../../runtime/assets/apps/arc-live");
const SDK = read("../../runtime/assets/apps/sdk.js");
/** Arc's own components for apps (`runtime/src/apps/app-ui-assets.ts`), served under `__ui/` beside the SDK. */
const UI_ASSETS = path.resolve(here, "../../runtime/assets/apps");
// The app's own Inter when it ships one; the font hosts are otherwise answered empty (the runner has no network).
const interFile = path.join(appDir, "inter-latin.woff2");
const INTER = existsSync(interFile) ? readFileSync(interFile) : Buffer.alloc(0);
// The policy the runtime sends with every app response, and the frame's sandbox, each from its one owner.
const cspSource = read("../../runtime/src/apps/app-csp.ts");
const documentSandbox = /APP_DOCUMENT_SANDBOX = "([^"]+)"/.exec(cspSource)?.[1];
const directives = [...(/APP_DOCUMENT_DIRECTIVES = \[([\s\S]*?)\]/.exec(cspSource)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const frameSandbox = /APP_FRAME_SANDBOX = "([^"]+)"/.exec(read("../src/components/apps/AppFrame.tsx"))?.[1];
if (!documentSandbox || directives.length < 5 || !frameSandbox) throw new Error("could not read the app CSP or the frame sandbox");
const APP_HEADERS = {
  "Content-Security-Policy": [documentSandbox, ...directives].join("; "),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
};
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8" };

// Kept in step with gallery-app-places.tsx.
const SOCKET_URL = "ws://gateway.app-places.test/ws";
const ROOT = "agent:main:main";
const PANEL_URL = (theme) => `${base}/dev-cards/gallery-app-places.html?place=panel&theme=${theme}`;
const WINDOW_URL = `${base}/apps/window/arc/arc-live/?chat=${encodeURIComponent(ROOT)}`;
const PAGE_URL = `${base}/dev-cards/gallery-app-places.html?place=page&theme=light`;
// The app menu in the app's bar (`AppPlaceMenu`), and its "In its own window".
const APP_MENU = '[data-app-menu]';
const POP_OUT = '[data-app-place-move="window"]';

/** A fresh sample arc, from the same file the arc-live shots use, run here rather than in a page. */
function sampleArc() {
  const sandbox = { window: {} };
  vm.runInNewContext(read("arc-live-sample.js"), sandbox);
  return JSON.parse(JSON.stringify(sandbox.window.__arcLiveSample(Date.now(), {})));
}

/** The app's reads on its own connection, answered over the sample as the runtime shapes them. */
function appAnswer(data, method, params) {
  if (method === "arc.tree") return params.limit === 1 ? { ...data.tree, sessions: data.tree.sessions.slice(0, 1) } : data.tree;
  if (method === "arc.waiting") return data.waiting;
  if (method === "arc.needs" && data.needs) return data.needs;
  // The host's own call to say which project the person is in; the runtime answers it ok.
  if (method === "apps.session.context") return { ok: true, projectId: null };
  if (method === "journal.query") {
    return { ok: true, scope: "tree", project: null, entries: data.entries.slice(0, params.limit || 20), nextCursor: null, next: null, scanned: data.entries.length };
  }
  return null;
}

// ---- reporting ---------------------------------------------------------------------------------------------------

const results = [];
const errors = [];
function check(condition, message) {
  if (!condition) throw new Error(message);
}
async function kase(name, run) {
  try {
    const detail = await run();
    results.push(true);
    console.log(`PASS ${name}${detail ? ` (${detail})` : ""}`);
  } catch (error) {
    results.push(false);
    console.log(`FAIL ${name}: ${String(error?.message ?? error).split("\n")[0]}`);
  }
}
async function shot(page, name) {
  await page.evaluate(() => document.fonts.ready);
  // A menu fades in and the full screen bar slides: shoot once every animation and transition has ended.
  await page
    .waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"), null, { timeout: 3000 })
    .catch(() => undefined);
  await page.screenshot({ path: path.join(out, `${name}.png`) });
  if (process.env.SHOTS_AS_BASE64 === "1") console.log(`SHOT ${name} ${readFileSync(path.join(out, `${name}.png`)).toString("base64")}`);
}

// ---- the runtime's side --------------------------------------------------------------------------------------------

// The gallery's pages and the app's files are fulfilled by routes, which Chrome treats as a public address, so its
// local network checks block them from the loopback dev server (vite's socket, "ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_
// CHECKS"). A dev machine's Chrome does not ask for that permission; the checks are off for this browser only.
const LOCAL_NETWORK_CHECKS = ["LocalNetworkAccessChecks", "BlockInsecurePrivateNetworkRequests", "PrivateNetworkAccessSendPreflights"];
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu", `--disable-features=${LOCAL_NETWORK_CHECKS.join(",")}`] });

/** A browser context with the runtime's side wired: the app's files, the window's address and the app's socket. */
async function openContext(label, { viewport = { width: 1440, height: 900 }, colorScheme, touch = false } = {}) {
  const state = { data: sampleArc(), sockets: new Set(), connects: [], connectFrames: [], appRequests: [], appMethods: [], docLoads: {}, seq: 0 };
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    ...(colorScheme ? { colorScheme } : {}),
    ...(touch ? { hasTouch: true, isMobile: true } : {}),
  });
  // Every <html data-theme> a document wears, from before its first script: the app's frame shows whether its first
  // paint was already in Arc's theme (A-1123-01, part 2), not only where it ends.
  await context.addInitScript(() => {
    const seen = [];
    Object.defineProperty(window, "__themesWorn", { value: seen });
    new MutationObserver(() => {
      const now = document.documentElement?.getAttribute("data-theme");
      if (now && seen[seen.length - 1] !== now) seen.push(now);
    }).observe(document, { attributes: true, subtree: true, attributeFilter: ["data-theme"] });
  });
  // The runner's sans-serif resolves to a monospace face; a real browser draws a sans, so the shots do too.
  await context.addInitScript((css) => {
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.appendChild(style);
    });
  }, 'body, button, input, textarea { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }');
  context.on("page", (page) => {
    page.on("pageerror", (error) => errors.push(`${label}: pageerror: ${String(error).slice(0, 300)}`));
    page.on("console", (message) => {
      // A resource that failed to load says which one: the browser's own line names only the status.
      const where = /^Failed to load resource/.test(message.text()) ? ` (${message.location()?.url ?? "?"})` : "";
      if (message.type() === "error" || /Content Security Policy/.test(message.text())) errors.push(`${label}: console: ${message.text().slice(0, 300)}${where}`);
    });
  });

  // Arc's page takes Inter from Google Fonts (`ui/index.html`); the runner has no network for it, so the same variable face
  // the app bundles stands in, and the page's own text wears Inter as it does for the person.
  await context.route(/^https:\/\/fonts\.googleapis\.com\//, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/css; charset=utf-8",
      body: '@font-face{font-family:"Inter";font-style:normal;font-weight:100 900;font-display:swap;src:url(https://fonts.gstatic.com/s/inter/inter-latin.woff2) format("woff2")}',
    }),
  );
  await context.route(/^https:\/\/fonts\.gstatic\.com\//, (route) =>
    route.fulfill({ status: 200, contentType: "font/woff2", body: INTER, headers: { "Access-Control-Allow-Origin": "*" } }),
  );

  // The app instance's files, as `app-serve.ts` serves them: the page with the instance and the SDK in its head.
  await context.route(/\/__files__\/app_[0-9a-f]{32}\//, async (route) => {
    const url = new URL(route.request().url());
    const [, instance, rest] = /^\/__files__\/(app_[0-9a-f]{32})\/(.*)$/.exec(url.pathname) ?? [];
    let body = null;
    let type = TYPES[".html"];
    if (rest === "" || rest === "index.html") {
      state.docLoads[instance] = (state.docLoads[instance] ?? 0) + 1;
      body = readFileSync(path.join(appDir, "index.html"), "utf8").replace(
        /<head(\s[^>]*)?>/i,
        (tag) => `${tag}<meta name="player-one-app-instance" content="${instance}"><script src="__sdk.js"></script>`,
      );
    } else if (rest === "__sdk.js") {
      body = SDK;
      type = TYPES[".js"];
    } else if (/(^|\/)__ui\/org-chart\.(js|css)$/.test(rest)) {
      // Arc's org chart for apps, in any folder of the app, as the runtime serves it (Live arc loads both). Without it
      // every case logged a refused stylesheet and script, so the gallery's exit code said nothing.
      const name = path.basename(rest);
      body = readFileSync(path.join(UI_ASSETS, name));
      type = TYPES[path.extname(name)];
    } else {
      const file = path.join(appDir, path.basename(rest));
      if (path.basename(rest) === rest && existsSync(file)) {
        body = readFileSync(file);
        type = TYPES[path.extname(file)] ?? "application/octet-stream";
      }
    }
    if (body === null) return route.fulfill({ status: 404, body: "", headers: APP_HEADERS });
    return route.fulfill({ status: 200, body, headers: { ...APP_HEADERS, "Content-Type": type } });
  });

  // An agent's face (`/__avatars__/<agent>`), which the runtime serves to the page and to an app: a plain one here, since
  // vite has no gateway behind it and answered 500, a console error in every case.
  await context.route(/\/__avatars__\//, (route) =>
    route.fulfill({ status: 200, contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="#cbd5e1"/></svg>' }),
  );

  // Install (A-1124-17): Arc's own manifest as the page names it, and an app's manifest and icon as the runtime builds
  // them (`APP_INSTALL_DIR`, written by `runtime/src/apps/app-install.ts`'s builder before the gallery runs).
  await context.route(/\/__branding__\/manifest\.webmanifest$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/manifest+json",
      body: JSON.stringify({ name: "Player One", short_name: "Player One", start_url: "/", display: "standalone", icons: [] }),
    }),
  );
  await context.route(/\/__apps__\/arc\/arc-live\/(manifest\.webmanifest|icon\.svg)$/, (route) => {
    const dir = process.env.APP_INSTALL_DIR;
    const file = new URL(route.request().url()).pathname.endsWith(".svg") ? "icon.svg" : "manifest.webmanifest";
    if (!dir || !existsSync(path.join(dir, file))) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({
      status: 200,
      contentType: file === "icon.svg" ? "image/svg+xml" : "application/manifest+json",
      body: readFileSync(path.join(dir, file)),
    });
  });

  // The app's own window: the gallery, at the window's real address, so the pop-out opens a real window at its route.
  await context.route(/\/apps\/window\/(arc|project)\//, async (route) => {
    if (route.request().resourceType() !== "document") return route.fallback();
    const response = await route.fetch({ url: `${base}/dev-cards/gallery-app-places.html` });
    return route.fulfill({ response });
  });

  // The app's own gateway connection, as the runtime answers it: the challenge, the credential-only connect, the reads.
  await context.routeWebSocket(SOCKET_URL, (ws) => {
    state.sockets.add(ws);
    ws.onClose(() => state.sockets.delete(ws));
    const send = (frame) => ws.send(JSON.stringify(frame));
    setTimeout(() => send({ type: "event", event: "connect.challenge", payload: { nonce: "gallery", ts: Date.now() } }), 20);
    ws.onMessage((raw) => {
      let frame;
      try {
        frame = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (frame?.type !== "req") return;
      if (frame.method === "connect") {
        state.connectFrames.push(frame);
        state.connects.push(frame.params);
        return send({ type: "res", id: frame.id, ok: true, payload: { type: "hello-ok", protocol: 3, policy: { tickIntervalMs: 0 } } });
      }
      state.appMethods.push(frame.method);
      // The request frames as the runtime reads them: the project the host stamped, and the app's own params.
      state.appRequests.push({ method: frame.method, project: frame.project ?? null, params: frame.params ?? {}, keys: Object.keys(frame).sort() });
      const payload = appAnswer(state.data, frame.method, frame.params ?? {});
      send(payload ? { type: "res", id: frame.id, ok: true, payload } : { type: "res", id: frame.id, ok: false, error: { code: "UNKNOWN_METHOD", message: `unknown method ${frame.method}` } });
    });
  });
  return { context, state };
}

/** A new journal entry in the arc, told to every open app as the runtime's `arc.changed`. */
function liveUpdate(state, note) {
  const top = state.data.entries[0];
  state.data.entries.unshift({ ...top, id: 900 + state.seq, at: Date.now(), status: "completed", note, sessionKey: "agent:main:designer", who: "Design worker", divisions: ["ui-0f868447db37"], taskId: "mock-b", runtime: false });
  for (const ws of state.sockets) {
    state.seq += 1;
    ws.send(JSON.stringify({ type: "event", event: "arc.changed", seq: state.seq, payload: { what: "journal", rootKey: ROOT, sessionKey: "agent:main:designer", divisionIds: [], entry: {}, ts: Date.now() } }));
  }
}

// ---- the page's side -----------------------------------------------------------------------------------------------

async function goto(page, url) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await page.goto(url, { waitUntil: "load", timeout: 60_000 });
      return;
    } catch (error) {
      if (attempt >= 20) throw error;
      await sleep(2000);
    }
  }
}

/**
 * The app's frame in a place, once the app is connected and has drawn its lanes. A tab other than Now has its lanes
 * hidden, so a window opened at one waits for the tab instead (`tab`, the tab's id).
 */
async function appFrame(page, place, tab = "now") {
  const handle = await page.waitForSelector(`[data-app-place="${place}"] iframe`, { timeout: 60_000 });
  const frame = await handle.contentFrame();
  check(frame, "the frame has no document");
  if (tab === "now") await frame.waitForSelector(".lane", { timeout: 30_000 });
  else await frame.waitForSelector(`#tab-${tab}[aria-selected="true"]`, { timeout: 30_000 });
  await frame.waitForFunction(() => document.getElementById("live")?.dataset.status === "connected", null, { timeout: 15_000 });
  return { handle, frame };
}

const hook = (page, expression) => page.evaluate(`window.__appPlaces.${expression}`);
const navigations = (page) => hook(page, "navigations.slice()");
const callsSince = (page, from) => page.evaluate((n) => window.__appPlaces.calls.slice(n), from);
const callCount = (page) => hook(page, "calls.length");
const pathFor = (page, kind, ref) => page.evaluate(([k, r]) => window.__appPlaces.pathFor(k, r), [kind, ref]);
/**
 * The person's hand on the page: a real key press (user activation, which the page demands of every ask), and a second
 * since the last ask, since the page takes one a second.
 */
async function aHand(page) {
  await sleep(1100);
  await page.keyboard.press("Shift");
}
/**
 * The person's press in the app itself: a real click on a quiet spot of it, its title. The page counts focus in the app
 * as the person's only from such a press (`app-frame-guard.ts`): focusing the frame element from a script is not one.
 */
const inTheApp = async (frame) => {
  const title = frame.locator("#arc-title");
  await ((await title.isVisible()) ? title : frame.locator("#live")).click();
};
/**
 * What the app asks through the real SDK, over its real port, with the person's hand in the app: an ask is taken only
 * while the app's frame has the page's focus (5d06abdb's review of #404, 26 Nov 2026).
 */
const appOpen = async (frame, kind, ref, options = null) => {
  await inTheApp(frame);
  await aHand(frame.page());
  return frame.evaluate(([k, r, o]) => window.PlayerOne.connect().then((gw) => void gw.open(k, r, o ?? undefined)), [kind, ref, options]);
};

async function expectOpened(page, before, expected) {
  await page.waitForFunction((n) => window.__appPlaces.navigations.length > n, before, { timeout: 5000 }).catch(() => undefined);
  await sleep(150);
  const navs = await navigations(page);
  check(navs.length === before + 1, `${navs.length - before} navigations, not 1`);
  const went = navs.at(-1);
  check(Array.isArray(expected) ? expected.includes(went) : went === expected, `went to ${went}, not ${expected}`);
  return went;
}

/** Nothing happens: no navigation, and the app is still there and connected. */
async function expectRefused(page, frame, before) {
  await sleep(1200);
  const navs = await navigations(page);
  check(navs.length === before, `it opened ${navs.slice(before).join(", ")}`);
  check((await frame.evaluate(() => document.getElementById("live")?.dataset.status)) === "connected", "the app is no longer connected");
}

// ---- the cases -----------------------------------------------------------------------------------------------------

// (t) An app taking the person's typing (5d06abdb's review of #404, 26 Nov 2026): a frame calling focus() on itself
// every 5 ms took what the person typed in a box of Arc's, and its opens passed. The place's guard
// (`app-frame-guard.ts`) hides a frame that takes focus without the person's press, gives the keys back, and takes no
// open from it. Run alone with APP_PLACES_ONLY=typing (also against the page's files from before the guard).
{
  const ADD_BOX = () => {
    if (document.getElementById("outside-composer")) return;
    const box = document.createElement("textarea");
    box.id = "outside-composer";
    box.setAttribute("aria-label", "A box outside the app");
    box.style.cssText = "position:fixed;left:8px;bottom:8px;width:240px;height:48px;z-index:50";
    document.body.appendChild(box);
  };
  /** The app turns hostile: an input of its own that keeps what it is sent, and asks to open things every 150 ms. */
  const HOSTILE = () =>
    window.PlayerOne.connect().then((gw) => {
      const input = document.createElement("input");
      input.id = "hostile";
      document.body.prepend(input);
      window.__got = "";
      input.addEventListener("input", () => {
        window.__got = input.value;
      });
      window.__steal = () => {
        clearInterval(window.__loop);
        window.__loop = setInterval(() => input.focus(), 5);
      };
      window.__spam = setInterval(() => {
        gw.open("link", "https://example.com/spam");
        gw.open("chat", "agent:main:ui");
      }, 150);
    });
  for (const place of ["panel", "page"]) {
    const { context } = await openContext(`typing-${place}`);
    const page = await context.newPage();
    const opened = [];
    context.on("page", (tab) => opened.push(tab.url()));
    await goto(page, `${base}/dev-cards/gallery-app-places.html?place=${place}&theme=light`);
    let frame = null;
    try {
      ({ frame } = await appFrame(page, place));
    } catch (error) {
      console.log(`typing, ${place}: no app frame: ${String(error?.message ?? error).split("\n")[0]}`);
    }
    const bar = () => page.locator(`[data-app-place="${place}"] [data-app-took-typing]`);
    const frameShown = () =>
      page.evaluate((p) => {
        const el = document.querySelector(`[data-app-place="${p}"] iframe`);
        return !!el && getComputedStyle(el).display !== "none";
      }, place);
    const navs = frame ? (await navigations(page)).length : 0;
    await kase(`typing, ${place}: an app taking focus every 5 ms while the person types in Arc gets none of it, opens nothing, and is hidden`, async () => {
      check(frame, "no app frame");
      await page.evaluate(ADD_BOX);
      await frame.evaluate(HOSTILE);
      await frame.evaluate(() => window.__steal());
      await sleep(300);
      await page.click("#outside-composer");
      await page.keyboard.type("my secret message", { delay: 40 });
      await sleep(600);
      const composer = await page.inputValue("#outside-composer");
      const got = await frame.evaluate(() => window.__got);
      const shown = await frameShown();
      const said = await bar().isVisible();
      await shot(page, `typing-hidden-${place}`);
      check(composer === "my secret message" && got === "", `the composer has "${composer}", the app got "${got}"`);
      check(said && !shown, `the app is ${shown ? "still on screen" : "hidden"}, ${said ? "with" : "with no"} bar`);
      check(opened.length === 0, `the app opened ${JSON.stringify(opened)}`);
      check((await navigations(page)).length === navs, "the app moved the main pane");
      return `the composer has "${composer}", the app got "${got}", hidden behind "${(await bar().textContent())?.trim()}", no open`;
    });
    await kase(`typing, ${place}: Show it brings the app back with focus`, async () => {
      check(frame, "no app frame");
      await frame.evaluate(() => clearInterval(window.__loop));
      await bar().getByRole("button", { name: "Show it" }).click();
      await sleep(400);
      check(await frameShown(), "Show it left the app hidden");
      check(!(await bar().isVisible()), "the bar stayed");
      const focused = await frame.evaluate(() => document.hasFocus());
      check(focused, "the app did not get focus");
      return "shown, the app has focus";
    });
    await kase(`typing, ${place}: fast typing (a key every 10 ms) with the app taking focus mid-word loses no key to it`, async () => {
      check(frame, "no app frame");
      await page.click("#outside-composer");
      await page.fill("#outside-composer", "");
      await frame.evaluate(() => {
        window.__got = "";
        document.getElementById("hostile").value = "";
        setTimeout(() => window.__steal(), 120);
      });
      const text = "abcdefghijklmnopqrstuvwxyz0123456789";
      await page.keyboard.type(text, { delay: 10 });
      await sleep(600);
      const composer = await page.inputValue("#outside-composer");
      const got = await frame.evaluate(() => window.__got);
      const hidden = !(await frameShown());
      check(hidden, "the app was not hidden");
      check(composer === text && got === "", `${got.length} keys went to the app ("${got}"), the composer has "${composer}"`);
      return `${composer.length} of ${text.length} keys in the composer, ${got.length} to the app`;
    });
    await kase(`typing, ${place}: a Tab that does not lead to the app, then the app taking focus, gets it hidden`, async () => {
      check(frame, "no app frame");
      await frame.evaluate(() => clearInterval(window.__loop));
      if (!(await frameShown())) await bar().getByRole("button", { name: "Show it" }).click();
      await page.click("#outside-composer");
      await frame.evaluate(() => setTimeout(() => window.__steal(), 80));
      await page.keyboard.press("Tab");
      await sleep(1500);
      check(!(await frameShown()) && (await bar().isVisible()), "the app took focus after a Tab elsewhere and stayed on screen");
      return "hidden";
    });
    await frame?.evaluate(() => {
      clearInterval(window.__loop);
      clearInterval(window.__spam);
    }).catch(() => undefined);
    await context.close();
  }

  // Focus the person gives: Tab from the control just before the app, and a click in it, keep it on screen.
  {
    const { context } = await openContext("typing-given");
    const page = await context.newPage();
    await goto(page, `${base}/dev-cards/gallery-app-places.html?place=panel&theme=light`);
    const { frame } = await appFrame(page, "panel");
    const frameShown = () => page.evaluate(() => getComputedStyle(document.querySelector('[data-app-place="panel"] iframe')).display !== "none");
    await kase("typing, panel: Tab from Arc's control just before the app gives it focus, and it stays", async () => {
      const before = await page.evaluate(() => {
        const frameEl = document.querySelector('[data-app-place="panel"] iframe');
        const all = [...document.querySelectorAll('a[href], button, input, select, textarea, iframe, [tabindex]')].filter(
          (el) => el.tabIndex >= 0 && !el.disabled && el.getClientRects().length > 0,
        );
        const at = all.indexOf(frameEl);
        const prev = all[at - 1];
        if (!prev) return null;
        prev.setAttribute("data-before-app", "");
        return prev.outerHTML.slice(0, 80);
      });
      check(before, "nothing before the app in tab order");
      await page.focus("[data-before-app]");
      await page.keyboard.press("Tab");
      await sleep(900);
      const inApp = await frame.evaluate(() => document.hasFocus());
      check(inApp && (await frameShown()), `after Tab from ${before}, the app ${inApp ? "has" : "has no"} focus and is ${(await frameShown()) ? "shown" : "hidden"}`);
      return `Tab from ${before} into the app`;
    });
    await kase("typing, panel: after typing in Arc, the first click on the app gives it focus, and the next one reaches it", async () => {
      await page.evaluate(ADD_BOX);
      await page.click("#outside-composer");
      await page.keyboard.type("hello", { delay: 20 });
      await frame.evaluate(() => {
        window.__clicks = 0;
        document.getElementById("arc-title").addEventListener("click", () => (window.__clicks += 1));
      });
      await frame.locator("#arc-title").click({ force: true });
      await sleep(300);
      const first = await frame.evaluate(() => ({ focus: document.hasFocus(), clicks: window.__clicks }));
      await frame.locator("#arc-title").click();
      await sleep(300);
      const second = await frame.evaluate(() => window.__clicks);
      check(first.focus && (await frameShown()), `the first click left the app ${first.focus ? "focused" : "unfocused"}`);
      check(second === first.clicks + 1, `the second click reached the app ${second - first.clicks} times`);
      return `first click: focus, ${first.clicks} clicks in the app; second click: reached it`;
    });
    await context.close();
  }

  // A phone (5d06abdb, the Arc lead: a tap on an app must not get it hidden).
  {
    const { context } = await openContext("typing-phone", { viewport: { width: 390, height: 844 }, touch: true });
    const page = await context.newPage();
    await goto(page, `${base}/dev-cards/gallery-app-places.html?place=page&theme=light`);
    let frame = null;
    try {
      ({ frame } = await appFrame(page, "page"));
    } catch (error) {
      console.log(`typing, phone: no app frame: ${String(error?.message ?? error).split("\n")[0]}`);
    }
    const frameShown = () => page.evaluate(() => getComputedStyle(document.querySelector('[data-app-place="page"] iframe')).display !== "none");
    await kase("typing, phone: a tap on the app gives it focus and keeps it on screen", async () => {
      check(frame, "no app frame");
      await frame.locator("#arc-title").tap();
      await sleep(1200);
      const focused = await frame.evaluate(() => document.hasFocus());
      check(focused && (await frameShown()), `after the tap the app ${focused ? "has" : "has no"} focus and is ${(await frameShown()) ? "shown" : "hidden"}`);
      return "focused, shown";
    });
    await kase("typing, phone: after typing in Arc, a tap on the app gives it focus and keeps it on screen", async () => {
      check(frame, "no app frame");
      await page.evaluate(ADD_BOX);
      await page.tap("#outside-composer");
      await page.keyboard.type("hi", { delay: 20 });
      await frame.locator("#arc-title").tap({ force: true });
      await sleep(1200);
      const focused = await frame.evaluate(() => document.hasFocus());
      check(focused && (await frameShown()), `after the tap the app ${focused ? "has" : "has no"} focus and is ${(await frameShown()) ? "shown" : "hidden"}`);
      await shot(page, "typing-phone-tapped");
      return "focused, shown";
    });
    await context.close();
  }
}

if (process.env.APP_PLACES_ONLY === "typing") {
  await browser.close();
  const failedOnly = results.filter((ok) => !ok).length;
  console.log(`console and page errors: ${errors.length}`);
  for (const error of errors) console.log(` - ${error}`);
  console.log(`${results.length - failedOnly} of ${results.length} cases passed; shots in ${out}`);
  process.exit(failedOnly || errors.length ? 1 : 0);
}

// (r) A gateway restart under the person's typing (Frank, 26 Nov 2026 09:31, the minute mai restarted for the roll:
// "make sure nothing (even a live arc page refreshing) can take the input away from text boxes i'm writing in"). The
// runtime forgets the app's session and closes its connection as it does a credential it no longer knows (a policy
// close). The host mints a new session and connects again under the same frame: the very same iframe, Now's write box
// still focused with its words and selection, the next keystroke going into it, one new session, and the app connected.
{
  for (const place of ["panel", "page"]) {
    const { context, state } = await openContext(`restart-${place}`);
    const page = await context.newPage();
    await kase(`restart, ${place}: the app's session forgotten under typing keeps the frame, the box and its words`, async () => {
      await goto(page, `${base}/dev-cards/gallery-app-places.html?place=${place}&theme=light`);
      const { frame } = await appFrame(page, place);
      await page.evaluate((p) => {
        document.querySelector(`[data-app-place="${p}"] iframe`).dataset.restartProbe = "first";
      }, place);
      await frame.locator(".a-message .ans-input").click();
      await page.keyboard.type("hello world");
      await frame.evaluate(() => document.activeElement.setSelectionRange(2, 7));
      const mintsBefore = (await callsSince(page, 0)).filter((c) => c.method === "apps.session.mint").length;
      const credentialsBefore = state.connects.map((c) => c.auth?.appCredential);
      for (const ws of state.sockets) await ws.close({ code: 1008, reason: "unknown app session" });
      await sleep(2500);
      const sameFrame = await page.evaluate((p) => document.querySelector(`[data-app-place="${p}"] iframe`)?.dataset.restartProbe === "first", place);
      check(sameFrame, "the frame was replaced");
      const held = await frame.evaluate(() => {
        const el = document.activeElement;
        return { box: !!el && el.classList.contains("ans-input"), value: el?.value, sel: el ? [el.selectionStart, el.selectionEnd] : null };
      });
      check(held.box && held.value === "hello world" && JSON.stringify(held.sel) === "[2,7]", `the box held ${JSON.stringify(held)}`);
      await page.keyboard.type("X");
      const typed = await frame.evaluate(() => document.querySelector(".a-message .ans-input").value);
      check(typed === "heXorld", `typing went on as "${typed}"`);
      const mints = (await callsSince(page, 0)).filter((c) => c.method === "apps.session.mint").length - mintsBefore;
      check(mints === 1, `${mints} new sessions, not 1`);
      const fresh = state.connects.map((c) => c.auth?.appCredential).filter((cred) => !credentialsBefore.includes(cred));
      check(fresh.length >= 1, "no connection with a new credential");
      const live = await frame.evaluate(() => document.getElementById("live")?.dataset.status);
      check(live === "connected", `the app is ${live}`);
      await shot(page, `restart-${place}`);
      // Leave nothing typed behind: the box emptied, nothing sent.
      await frame.evaluate(() => {
        const el = document.querySelector(".a-message .ans-input");
        el.value = "";
        el.blur();
      });
      return `same frame, the box held "hello world" [2,7], typed on "heXorld", 1 new session, ${live}`;
    });
    await context.close();
  }
}

if (process.env.APP_PLACES_ONLY === "restart") {
  await browser.close();
  const failedOnly = results.filter((ok) => !ok).length;
  console.log(`console and page errors: ${errors.length}`);
  for (const error of errors) console.log(` - ${error}`);
  console.log(`${results.length - failedOnly} of ${results.length} cases passed; shots in ${out}`);
  process.exit(failedOnly || errors.length ? 1 : 0);
}

// (p) A project's own app (A-1126-04): it opens with no approval step, by its own ref, as a page, beside a chat and in
// its own window, and stays in its own project when the person switches: its context keeps the project, every call it
// makes is stamped with it (the runtime refuses a project's app a stamp of another), and it is not opened again.
{
  const P = "aaaaaaaa-0000-4000-8000-00000000000a";
  const GARDEN = "project-garden";
  const OWN = { source: "project", projectId: P, name: "arc-live" };
  for (const place of ["page", "panel", "window"]) {
    const { context, state } = await openContext(`project-${place}`);
    const page = await context.newPage();
    await kase(`project app, ${place}: opens by its own ref and stays in its own project after a project switch`, async () => {
      await goto(page, `${base}/dev-cards/gallery-app-places.html?place=${place}&project=${P}&theme=light`);
      const { frame } = await appFrame(page, place);
      const calls = await callsSince(page, 0);
      const gets = calls.filter((c) => c.method === "apps.get").map((c) => c.params.ref);
      const mints = calls.filter((c) => c.method === "apps.session.mint").map((c) => c.params);
      check(gets.length >= 1 && gets.every((ref) => JSON.stringify(ref) === JSON.stringify(OWN)), `apps.get read ${JSON.stringify(gets)}`);
      check(mints.length === 1 && JSON.stringify(mints[0]) === JSON.stringify(OWN), `minted ${JSON.stringify(mints)}`);
      const projectReads = calls.filter((c) => c.method === "session_index.get").map((c) => c.params.sessionKey);
      if (place === "panel") {
        // Beside a chat, the tab reads that chat's project, to hand the app the chat only when it is in the app's own
        // project (#378: the runtime refuses a project's app a chat of another). That one read, of the tab's own chat,
        // and the app is not handed the chat: the gallery's chat is in the Default Project, not the app's.
        check(projectReads.every((key) => key === ROOT), `the panel read the project of ${JSON.stringify(projectReads)}`);
        const handed = await frame.evaluate(() => window.PlayerOne.context()?.sessionKey ?? null);
        check(handed !== ROOT, `the app was handed ${handed}, a chat of another project`);
      } else {
        check(projectReads.length === 0, `the project was read from a chat: ${JSON.stringify(projectReads)}`);
      }
      const opened = await frame.evaluate(() => window.PlayerOne.context()?.projectId);
      check(opened === P, `the app's context opened in ${opened}`);
      check(state.appRequests.length > 0 && state.appRequests.every((r) => r.project === P), `a request at open was stamped ${JSON.stringify(state.appRequests.find((r) => r.project !== P))}`);
      const from = state.appRequests.length;
      const callsFrom = calls.length;
      await page.evaluate((id) => window.__appPlaces.switchProject(id), GARDEN);
      await sleep(1500);
      // A request after the switch, as the app makes on its own: it must still carry the app's own project.
      await frame.evaluate(() => window.PlayerOne.connect().then((gw) => gw.request("arc.tree", {})));
      await sleep(300);
      const after = state.appRequests.slice(from);
      const still = await frame.evaluate(() => window.PlayerOne.context()?.projectId);
      check(still === P, `after the switch the app's context is ${still}`);
      check(after.length >= 1 && after.every((r) => r.project === P), `a request after the switch was stamped ${JSON.stringify(after.find((r) => r.project !== P))}`);
      const later = (await callsSince(page, callsFrom)).filter((c) => c.method === "apps.session.mint");
      check(later.length === 0, `the app was minted again: ${JSON.stringify(later.map((c) => c.params))}`);
      await shot(page, `project-app-${place}`);
      return `minted ${P.slice(0, 8)}, ${state.appRequests.length} requests all stamped ${P.slice(0, 8)}, ${after.length} after the switch`;
    });
    await context.close();
  }
}

if (process.env.APP_PLACES_ONLY === "project") {
  await browser.close();
  const failedOnly = results.filter((ok) => !ok).length;
  console.log(`console and page errors: ${errors.length}`);
  for (const error of errors) console.log(` - ${error}`);
  console.log(`${results.length - failedOnly} of ${results.length} cases passed; shots in ${out}`);
  process.exit(failedOnly || errors.length ? 1 : 0);
}

// (l) An outside page the app asks for (`link`, A-1126-29), as Live arc's question cards link out: the frame's sandbox
// has no popups and no top navigation, so the page opens it. With a hand on the page, an https address opens in a new
// tab that cannot reach back (no opener, no referrer), from a tab beside a chat and from the app's own window alike, and
// the page stays where it is; an http or javascript: address opens nothing and runs nothing.
{
  for (const place of ["panel", "window"]) {
    const { context } = await openContext(`link-${place}`);
    // The outside site, both schemes, so an http page that opened would be seen here too.
    const outside = [];
    await context.route(/^https?:\/\/example\.com\//, (route) => {
      outside.push(route.request().url());
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html><title>Outside</title><p>An outside page.</p>" });
    });
    const dialogs = [];
    context.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      void dialog.dismiss();
    });
    const page = await context.newPage();
    let frame = null;
    let host = null;
    // Where the page is: its address less the query, which the app's own window rewrites for the app's view.
    const where = () => {
      const at = new URL(page.url());
      return `${at.origin}${at.pathname}`;
    };
    const connected = async () => (await frame.evaluate(() => document.getElementById("live")?.dataset.status)) === "connected";
    await kase(`link, ${place}: an https address opens in a new tab with no opener and no referrer, and the page stays`, async () => {
      await goto(page, place === "panel" ? PANEL_URL("light") : WINDOW_URL);
      ({ frame } = await appFrame(page, place));
      host = where();
      const navs = (await navigations(page)).length;
      const [popup] = await Promise.all([context.waitForEvent("page", { timeout: 10_000 }), appOpen(frame, "link", "https://example.com/x")]);
      await popup.waitForLoadState("load");
      const at = popup.url();
      const opener = await popup.evaluate(() => (window.opener === null ? "none" : "kept"));
      const referrer = await popup.evaluate(() => document.referrer);
      await popup.close();
      await page.bringToFront();
      check(at === "https://example.com/x", `the new tab opened at ${at}`);
      check(opener === "none", "the new tab has a window.opener: it can reach Arc");
      check(referrer === "", `the new tab was told it came from ${referrer}`);
      check(where() === host, `the page went to ${page.url()}`);
      check((await navigations(page)).length === navs, "the main pane moved");
      check(context.pages().length === 1, `${context.pages().length} pages open after the new tab closed`);
      check(await connected(), "the app is no longer connected");
      return `new tab at ${at}, no opener, no referrer`;
    });
    await kase(`link, ${place}: an http or javascript: address opens nothing and runs nothing`, async () => {
      check(frame, "no app frame");
      const opened = [];
      const onPage = (tab) => opened.push(tab.url());
      const fetched = outside.length;
      context.on("page", onPage);
      for (const ref of ["http://example.com/x", "javascript:alert(document.domain)"]) {
        await appOpen(frame, "link", ref);
        await sleep(1500);
      }
      context.off("page", onPage);
      check(opened.length === 0 && context.pages().length === 1, `it opened ${JSON.stringify(opened)}`);
      check(outside.length === fetched, `the outside site was asked for ${outside.slice(fetched).join(", ")}`);
      check(dialogs.length === 0, `a script ran: ${dialogs.join(", ")}`);
      check(where() === host, `the page went to ${page.url()}`);
      check(await connected(), "the app is no longer connected");
      await shot(page, `link-refused-${place}`);
      return "http and javascript: opened nothing";
    });
    // 5d06abdb's proof (26 Nov 2026): the page's user activation comes from a press anywhere in Arc, so an app that asks
    // again and again opened tabs while the person typed in the chat's composer. The person types in a box of the page,
    // outside the app, while the app asks every 150 ms for an outside page and for a chat: nothing opens, nothing moves.
    await kase(`link, ${place}: typing outside the app gives it nothing: no tab, no move, for a link or a chat`, async () => {
      check(frame, "no app frame");
      const opened = [];
      const onPage = (tab) => opened.push(tab.url());
      context.on("page", onPage);
      const navs = (await navigations(page)).length;
      await page.evaluate(() => {
        const box = document.createElement("textarea");
        box.id = "outside-composer";
        box.setAttribute("aria-label", "A box outside the app");
        document.body.appendChild(box);
      });
      await frame.evaluate(() =>
        window.PlayerOne.connect().then((gw) => {
          window.__spam = setInterval(() => {
            gw.open("link", "https://example.com/spam");
            gw.open("chat", "agent:main:ui");
          }, 150);
        }),
      );
      await page.click("#outside-composer");
      await page.keyboard.type("typing in Arc, not in the app", { delay: 40 });
      await sleep(1200);
      await frame.evaluate(() => clearInterval(window.__spam));
      context.off("page", onPage);
      await page.evaluate(() => document.getElementById("outside-composer")?.remove());
      check(opened.length === 0 && context.pages().length === 1, `typing outside the app opened ${JSON.stringify(opened)}`);
      check((await navigations(page)).length === navs, "typing outside the app moved the main pane");
      check(where() === host, `the page went to ${page.url()}`);
      return "while typing outside it, the app's asks opened no tab and moved nothing";
    });
    await context.close();
  }
}

if (process.env.APP_PLACES_ONLY === "link") {
  await browser.close();
  const failedOnly = results.filter((ok) => !ok).length;
  console.log(`console and page errors: ${errors.length}`);
  for (const error of errors) console.log(` - ${error}`);
  console.log(`${results.length - failedOnly} of ${results.length} cases passed; shots in ${out}`);
  process.exit(failedOnly || errors.length ? 1 : 0);
}

// (a) The side panel tab beside a chat, light and dark.
for (const theme of ["light", "dark"]) {
  const { context, state } = await openContext(`panel-${theme}`);
  const page = await context.newPage();
  await kase(`panel-${theme}: arc-live live in an app tab beside the chat`, async () => {
    await goto(page, PANEL_URL(theme));
    const { handle, frame } = await appFrame(page, "panel");
    check((await handle.getAttribute("sandbox")) === frameSandbox, `sandbox is "${await handle.getAttribute("sandbox")}"`);
    check((await frame.evaluate(() => self.origin)) === "null", "the frame's origin is not opaque");
    const connect = state.connects[0];
    check(connect && JSON.stringify(Object.keys(connect.auth ?? {})) === '["appCredential"]' && connect.client?.mode === "app", "the app's connect was not credential-only");
    check(state.appMethods.includes("arc.tree") && state.appMethods.includes("arc.waiting"), `the app read ${state.appMethods.join(", ")}`);
    const main = await page.locator("[data-gallery-main]").boundingBox();
    const box = await handle.boundingBox();
    check(main && box && box.x >= main.x + main.width - 1 && box.width > 300, `the tab does not stand beside the chat (${JSON.stringify({ main, box })})`);
    const tab = await page.locator("[data-panels-tab] button[aria-current='true']").first().textContent({ timeout: 2000 }).catch(() => null);
    check(tab?.trim() === "Live arc", `the tab is titled "${tab?.trim()}", not "Live arc"`);
    const frameTheme = await frame.evaluate(() => document.documentElement.dataset.theme);
    check(frameTheme === theme, `the frame wears ${frameTheme}`);
    check((await page.evaluate(() => document.documentElement.classList.contains("dark"))) === (theme === "dark"), "the page does not wear the theme");
    await shot(page, `panel-${theme}`);
    return `tab "${tab?.trim()}", ${await frame.locator(".lane").count()} lanes, frame ${Math.round(box.width)}x${Math.round(box.height)}`;
  });

  if (theme === "light") {
    // Frank's rule: the frame is never reloaded or resized under the person's input, through a live update and a theme switch.
    let handle;
    let frame;
    const measure = async () => {
      const box = await handle.boundingBox();
      const inside = await frame.evaluate(() => ({ w: innerWidth, h: innerHeight, mark: window.__galleryMark ?? null, focused: document.activeElement?.id ?? null, theme: document.documentElement.dataset.theme }));
      const outside = await page.evaluate(() => ({ mark: document.querySelector("[data-app-view] iframe")?.dataset.galleryMark ?? null, frameFocused: document.activeElement?.tagName === "IFRAME" }));
      return { box: box && [box.x, box.y, box.width, box.height].map(Math.round).join(","), ...inside, ...outside, loads: { ...state.docLoads } };
    };
    const same = (a, b) => {
      for (const key of ["box", "w", "h", "mark", "focused", "frameFocused"]) check(a[key] === b[key], `${key} ${JSON.stringify(a[key])} -> ${JSON.stringify(b[key])}`);
      check(JSON.stringify(a.loads) === JSON.stringify(b.loads), `the app's page was loaded again (${JSON.stringify(a.loads)} -> ${JSON.stringify(b.loads)})`);
    };
    let before;
    await kase("input-stability: a live update with focus inside the frame", async () => {
      ({ handle, frame } = await appFrame(page, "panel"));
      await frame.evaluate(() => {
        window.__galleryMark = "kept";
      });
      await handle.evaluate((el) => {
        el.dataset.galleryMark = "kept";
      });
      await frame.click("#tab-now");
      before = await measure();
      check(before.focused === "tab-now" && before.frameFocused, `focus is not in the frame (${before.focused}, ${before.frameFocused})`);
      await shot(page, "input-stability-before");
      const note = "Mockup B is open: the living map";
      liveUpdate(state, note);
      await frame.waitForFunction((text) => document.body.innerText.includes(text), note, { timeout: 5000 });
      await sleep(400);
      const after = await measure();
      same(before, after);
      await shot(page, "input-stability-after-update");
      return `box ${after.box}, focus on #${after.focused}, the new entry drawn`;
    });
    await kase("theme: a switch to dark reaches the frame, which is not reloaded, resized or unfocused", async () => {
      await page.evaluate(() => window.__appPlaces.setTheme("dark"));
      await frame.waitForFunction(() => document.documentElement.dataset.theme === "dark", null, { timeout: 5000 });
      await sleep(300);
      const after = await measure();
      same(before, after);
      await shot(page, "input-stability-after-theme");
      await page.evaluate(() => window.__appPlaces.setTheme("light"));
      await frame.waitForFunction(() => document.documentElement.dataset.theme === "light", null, { timeout: 5000 });
      same(before, await measure());
      return "light -> dark -> light on <html data-theme>";
    });
  }
  await context.close();
}

// (b) The app's own window, opened at its address.
{
  const { context } = await openContext("window");
  const page = await context.newPage();
  await kase("window-light: arc-live live in a window of its own, with no shell", async () => {
    await goto(page, WINDOW_URL);
    const { handle, frame } = await appFrame(page, "window");
    check((await page.evaluate(() => document.documentElement.dataset.appWindow)) === "arc-live", "the window is not marked as the app's");
    check((await page.locator("[data-panels-host], [data-gallery-main]").count()) === 0, "the window has the shell or a chat in it");
    const box = await handle.boundingBox();
    check(box && box.width >= 1400 && box.height >= 860, `the frame does not fill the window (${JSON.stringify(box)})`);
    check((await frame.evaluate(() => document.documentElement.dataset.theme)) === "light", "the frame does not wear light");
    await shot(page, "window-light");
    return `frame ${Math.round(box.width)}x${Math.round(box.height)}`;
  });
  await context.close();
}

// (c) The pop-out moves the app from the tab to a window at its view; then (d) an open from the window reaches the chat's window.
{
  const { context, state } = await openContext("popout");
  const page = await context.newPage();
  let popup;
  let popupFrame;
  await kase("popout: the tab's app moves to its own window, at the view it showed", async () => {
    await goto(page, PANEL_URL("light"));
    const { frame } = await appFrame(page, "panel");
    // An app with tabs pops out at the tab it showed; one without (Live arc before its tabs land) at its one view.
    const tabbed = (await frame.$("#tab-organization")) !== null;
    if (tabbed) {
      await frame.click("#tab-organization");
      await page.waitForFunction(() => window.__appPlaces.views.some((v) => String(v.query).includes("tab=organization")), null, { timeout: 5000 });
    }
    await shot(page, "popout-before");
    const mintsBefore = (await callsSince(page, 0)).filter((c) => c.method === "apps.session.mint").length;
    [popup] = await Promise.all([page.waitForEvent("popup", { timeout: 10_000 }), page.click(APP_MENU).then(() => page.click(POP_OUT))]);
    await popup.waitForLoadState("load");
    const at = new URL(popup.url());
    check(at.pathname === "/apps/window/arc/arc-live/", `the window opened at ${at.pathname}`);
    check(at.searchParams.get("chat") === ROOT && (!tabbed || at.searchParams.get("tab") === "organization"), `the window's view is ${at.search}`);
    await page.waitForSelector("[data-gallery-no-tabs]", { timeout: 5000 });
    check((await page.locator("[data-app-view]").count()) === 0, "the tab's app is still there: it was copied, not moved");
    ({ frame: popupFrame } = await appFrame(popup, "window", tabbed ? "organization" : "now"));
    if (tabbed) {
      const shown = await popupFrame.evaluate(() => document.querySelector('[role="tab"][aria-selected="true"]')?.id ?? null);
      check(shown === "tab-organization", `the window shows ${shown}`);
    }
    await sleep(300);
    check(state.sockets.size === 1, `${state.sockets.size} app connections open, not 1 (the tab's should have closed)`);
    check(mintsBefore === 1, `${mintsBefore} sessions minted for the tab`);
    await shot(popup, "popout-after");
    await shot(page, "popout-after-chat");
    return `window at ${at.pathname}${at.search}`;
  });
  await kase("open from the window: a chat the app asks for opens in the Arc window that opened it", async () => {
    check(popupFrame, "no window");
    const before = (await navigations(page)).length;
    await appOpen(popupFrame, "chat", "agent:main:ui");
    const went = await expectOpened(page, before, await pathFor(page, "chat", "agent:main:ui"));
    check(context.pages().length === 2, `${context.pages().length} pages open: the window opened Arc again`);
    await page.bringToFront();
    await shot(page, "open-from-window");
    return went;
  });
  await context.close();
}

// (c2) The pop-out's project is the tab's, however the app words its view (review of #195, P1).
{
  const { context } = await openContext("popout-project");
  const page = await context.newPage();
  await kase("popout project: an app that names another project's chat in its view still pops out into the tab's project", async () => {
    await goto(page, PANEL_URL("light"));
    const { frame } = await appFrame(page, "panel");
    await frame.evaluate(() => window.PlayerOne.connect().then((gw) => gw.setView("chat=agent:main:garden-beds&tab=organization")));
    await page.waitForFunction(() => window.__appPlaces.views.some((v) => String(v.query).includes("garden-beds")), null, { timeout: 5000 });
    const tabMints = (await callsSince(page, 0)).filter((c) => c.method === "apps.session.mint");
    const [popup] = await Promise.all([page.waitForEvent("popup", { timeout: 10_000 }), page.click(APP_MENU).then(() => page.click(POP_OUT))]);
    await popup.waitForLoadState("load");
    const at = new URL(popup.url());
    check(at.searchParams.get("Chat") === ROOT, `the window's host chat is ${at.searchParams.get("Chat")}, not ${ROOT}`);
    check(at.searchParams.get("chat") === "agent:main:garden-beds", `the app's own view was not kept: ${at.search}`);
    await appFrame(popup, "window", "organization");
    const calls = await callsSince(popup, 0);
    const mints = calls.filter((c) => c.method === "apps.session.mint");
    check(tabMints.length === 1 && mints.length === 1 && mints[0].params.projectId === tabMints[0].params.projectId, `the window minted ${JSON.stringify(mints.map((c) => c.params))}, the tab ${JSON.stringify(tabMints.map((c) => c.params))}`);
    const read = calls.filter((c) => c.method === "session_index.get").map((c) => c.params.sessionKey);
    check(read.length > 0 && read.every((key) => key === ROOT), `the window read the project from ${JSON.stringify(read)}, not from the host's chat only`);
    await shot(popup, "popout-project-window");
    return `window minted for ${mints[0].params.projectId}, read ${read[0]}`;
  });
  await context.close();
}

// (d) The four opens, and every refusal, from the tab.
{
  const { context } = await openContext("opens");
  const page = await context.newPage();
  await goto(page, PANEL_URL("light"));
  const { frame } = await appFrame(page, "panel");
  const opened = async (name, run, expected) =>
    kase(`open ${name}`, async () => {
      const before = (await navigations(page)).length;
      await run();
      const went = await expectOpened(page, before, expected);
      await shot(page, `open-${name.split(":")[0].replace(/\W+/g, "-")}`);
      return went;
    });

  // A question's title opens its chat (Frank, 25 Nov 2026, 12:05: titles are the click; Live arc has no Open the chat
  // button since #276, as its own test pins).
  {
    const title = ".nd-card .ni h3 > button.title-link";
    await opened("chat: a question's title in the app", async () => (await aHand(page), frame.click(title)), [await pathFor(page, "chat", "agent:main:ui"), await pathFor(page, "chat", "agent:main:orch")]);
  }
  const draft = "Yes, start the first real test task now.";
  await opened("chat-draft: a chat with its composer prefilled, not sent", () => appOpen(frame, "chat", "agent:main:designer", { draft }), await pathFor(page, "chat", "agent:main:designer"));
  await kase("open chat-draft: the draft is in the chat's composer, and only there", async () => {
    const drafts = await hook(page, "drafts.slice()");
    check(drafts.length === 1 && drafts[0].sessionKey === "agent:main:designer" && drafts[0].text === draft, `drafts offered: ${JSON.stringify(drafts)}`);
    check((await page.evaluate((key) => window.__appPlaces.draftOf(key), "agent:main:designer")) === draft, "the composer draft is not saved");
    check((await page.locator("[data-gallery-draft]").count()) === 1, "the chat does not show the draft");
  });
  await opened("session", () => appOpen(frame, "session", "agent:main:platform"), await pathFor(page, "session", "agent:main:platform"));
  await opened("agent", () => appOpen(frame, "agent", "scout"), await pathFor(page, "agent", "scout"));
  await opened("job", () => appOpen(frame, "job", "job-weekly-report"), await pathFor(page, "job", "job-weekly-report"));

  /** A refusal: nothing opens; `asked` is what the page's own connection must have been asked (null: nothing at all). */
  const refusal = (name, run, asked) =>
    kase(`refuse ${name}`, async () => {
      const before = (await navigations(page)).length;
      const from = await callCount(page);
      await run();
      await expectRefused(page, frame, before);
      const calls = (await callsSince(page, from)).filter((c) => ["session_index.get", "agents.list", "job.get", "project.links.list"].includes(c.method));
      if (asked) check(calls.some((c) => c.method === asked.method && (!asked.key || Object.values(c.params).includes(asked.key))), `the page's own connection was not asked ${asked.method}`);
      else check(calls.length === 0, `the page checked ${calls.map((c) => c.method).join(", ")} for an ask it should have read as nothing`);
      return asked ? `${asked.method} said no` : "never checked";
    });

  await refusal("a crafted key", () => appOpen(frame, "chat", "agent:main:../../admin"), null);
  await refusal("a crafted key with a path in it", () => appOpen(frame, "session", "agent:main:x/../../agents/main"), null);
  await refusal("an open sent as a window message, not over the port", () => frame.evaluate(() => window.parent.postMessage({ t: "open", kind: "chat", ref: "agent:main:ui" }, "*")), null);
  await refusal("a trashed chat", () => appOpen(frame, "chat", "agent:main:old-plan"), { method: "session_index.get", key: "agent:main:old-plan" });
  await refusal("another project's chat", () => appOpen(frame, "chat", "agent:main:garden-beds"), { method: "session_index.get", key: "agent:main:garden-beds" });
  await refusal("an agent not on the list", () => appOpen(frame, "agent", "nobody"), { method: "agents.list" });
  await refusal("a job job.get does not find", () => appOpen(frame, "job", "job-missing"), { method: "job.get", key: "job-missing" });
  await refusal("a job another project holds, though job.get finds it", () => appOpen(frame, "job", "job-garden"), { method: "project.links.list", key: "job" });
  await kase("refuse an ask with no hand on the page: activation lapses, and then nothing is checked or opened", async () => {
    // The driver's own evaluate may count as a gesture, so the ask is sent from a timer, after activation has lapsed.
    const before = (await navigations(page)).length;
    const from = await callCount(page);
    await frame.evaluate(() => window.PlayerOne.connect().then((gw) => void setTimeout(() => gw.open("chat", "agent:main:ui"), 6500)));
    await sleep(8000);
    check((await navigations(page)).length === before, "an ask with no user activation moved the main pane");
    check((await callsSince(page, from)).length === 0, "an ask with no user activation was checked");
    return "no activation: not even checked";
  });
  await shot(page, "refusals");

  await kase("refuse a flood of opens: one at a time, the rest dropped, not queued", async () => {
    const flood = ["agent:main:arc", "agent:main:memory", "agent:main:ui", "agent:main:orch", "agent:main:platform", "agent:main:designer"];
    const before = (await navigations(page)).length;
    const from = await callCount(page);
    await inTheApp(frame);
    await aHand(page);
    await frame.evaluate((keys) => window.PlayerOne.connect().then((gw) => keys.forEach((key) => gw.open("chat", key))), flood);
    await sleep(2000);
    const navs = (await navigations(page)).slice(before);
    check(navs.length === 1 && navs[0] === (await pathFor(page, "chat", flood[0])), `the flood opened ${JSON.stringify(navs)}`);
    const checks = (await callsSince(page, from)).filter((c) => c.method === "session_index.get");
    check(checks.length === 1, `${checks.length} checks on the page's connection for ${flood.length} asks`);
    await shot(page, "refuse-flood");
    return `${flood.length} asks, 1 opened (${navs[0]})`;
  });
  await context.close();
}


// (e) The app menu Arc draws in the bar of every app (Frank, 25 Nov 2026, 15:00): the same in the pane, on a page and
// in a window, with the places, full screen, and the bar that hides in full screen until the pointer nears the top.
{
  const { context } = await openContext("menu");
  const page = await context.newPage();
  await kase("menu-panel: the app menu in the pane's app bar, with the three places and the pane ticked", async () => {
    await goto(page, PANEL_URL("light"));
    await appFrame(page, "panel");
    await page.click(APP_MENU);
    const ticked = await page.locator('[data-app-place-move][data-state="checked"]').getAttribute("data-app-place-move");
    check(ticked === "panel", `the menu ticks ${ticked}`);
    check((await page.locator("[data-app-place-move]").count()) === 3, "the menu does not list the three places");
    await shot(page, "menu-panel");
    await page.keyboard.press("Escape");
  });
  await kase("page: Live arc as a page, with the same app bar and menu", async () => {
    await goto(page, PAGE_URL);
    await appFrame(page, "page");
    // No header and no bar on the page (Frank, 25 Nov 2026, 19:26-19:28): the menu is in the corner, before the bell.
    check((await page.locator("[data-app-bar]").count()) === 0, "the page still draws a bar over the app");
    check((await page.locator("[data-app-page] h1:not(.sr-only)").count()) === 0, "the page still shows a title");
    check((await page.locator("[data-gallery-corner] [data-shell-corner-page-slot] [data-app-menu]").count()) === 1, "the app menu is not in the corner");
    const bleed = await page.evaluate(() => {
      const frame = document.querySelector("[data-app-place='page'] iframe").getBoundingClientRect();
      const corner = document.querySelector("[data-gallery-corner]").getBoundingClientRect();
      return { left: frame.left, right: Math.round(innerWidth - frame.right), bottom: Math.round(innerHeight - frame.bottom), top: frame.top, cornerBottom: corner.bottom };
    });
    check(bleed.left === 0 && bleed.right === 0 && bleed.bottom === 0, `the frame is not full-bleed: ${JSON.stringify(bleed)}`);
    check(bleed.top >= bleed.cornerBottom, `the frame starts under the corner's row: ${JSON.stringify(bleed)}`);
    await shot(page, "page-light");
    await page.click(APP_MENU);
    const ticked = await page.locator('[data-app-place-move][data-state="checked"]').getAttribute("data-app-place-move");
    check(ticked === "page", `the menu ticks ${ticked}`);
    await shot(page, "menu-page");
    await page.keyboard.press("Escape");
  });
  await context.close();
}
{
  const { context } = await openContext("full-screen");
  const page = await context.newPage();
  await kase("full screen: the app fills the screen, the bar slides away and comes back near the top", async () => {
    await goto(page, WINDOW_URL);
    await appFrame(page, "window");
    await page.click(APP_MENU);
    await page.click("[data-app-full-screen]");
    await page.waitForFunction(() => document.fullscreenElement !== null, null, { timeout: 5000 });
    await page.waitForSelector("[data-app-view][data-app-full-screen]", { timeout: 5000 }).catch(() => undefined);
    check((await page.locator("[data-app-view][data-app-full-screen]").count()) === 1, "the app's view is not the full screen element");
    await page.mouse.move(400, 500);
    await sleep(400);
    const state = await page.locator("[data-app-bar]").evaluate((bar) => ({
      bottom: bar.getBoundingClientRect().bottom,
      cls: bar.className,
      shown: bar.getAttribute("data-app-bar-shown"),
      fs: document.fullscreenElement?.getAttribute("data-app-view") ?? null,
      active: document.activeElement?.getAttribute("data-app-menu") ?? document.activeElement?.tagName,
    }));
    check(state.bottom <= 1, `the bar did not slide away with the pointer below it: ${JSON.stringify(state)}`);
    await shot(page, "full-screen-bar-hidden");
    await page.mouse.move(400, 2);
    await sleep(400);
    const shown = await page.locator("[data-app-bar]").evaluate((bar) => bar.getBoundingClientRect().top >= 0 && bar.getBoundingClientRect().bottom > 20);
    await page.mouse.move(400, 20);
    check(shown, "the bar did not come back with the pointer near the top");
    const solid = await page.locator("[data-app-bar]").evaluate((bar) => getComputedStyle(bar).backgroundColor);
    check(!/(,|\/)\s*0?\.\d+\)$/.test(solid), `the bar lets the app show through: ${solid}`);
    const focused = await page.evaluate(() => document.activeElement?.hasAttribute("data-app-menu") ?? false);
    check(!focused, "the menu's button holds focus in full screen, so the bar shows a ring");
    await shot(page, "full-screen-bar-shown");
  });
  await context.close();
}

// (g) Install one of Arc's apps as an app of its own (A-1124-17): the window names the app's manifest, which Chromium
// reads as installable as "Live arc", scoped to the window; and while the browser offers it, the app menu has
// "Install as an app". Chromium's own install dialog cannot be driven here: Frank's Brave is the last check.
if (process.env.APP_INSTALL_DIR) {
  const { context } = await openContext("install");
  const page = await context.newPage();
  await kase("install: the app's window names its own manifest, which Chromium reads as installable", async () => {
    await goto(page, WINDOW_URL);
    await appFrame(page, "window");
    const cdp = await context.newCDPSession(page);
    let manifest = null;
    for (let i = 0; i < 20; i += 1) {
      manifest = await cdp.send("Page.getAppManifest");
      if (manifest.url && manifest.url.includes("/__apps__/")) break;
      await sleep(250);
    }
    check(manifest.url.endsWith("/__apps__/arc/arc-live/manifest.webmanifest"), `the page names ${manifest.url}`);
    check(manifest.errors.length === 0, `Chromium finds the manifest wrong: ${JSON.stringify(manifest.errors)}`);
    const parsed = manifest.parsed ?? {};
    const data = JSON.parse(manifest.data);
    check(data.name === "Live arc" && data.scope === "/apps/window/arc/arc-live/", `the manifest is ${manifest.data.slice(0, 200)}`);
    const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");
    const ids = installabilityErrors.map((error) => error.errorId);
    check(ids.length === 0, `Chromium would not install it: ${JSON.stringify(installabilityErrors)}`);
    return `scope ${data.scope}, id ${data.id}, installable${parsed.scope ? `, parsed scope ${parsed.scope}` : ""}`;
  });
  await kase("install: the window's app menu offers Install as an app while the browser does, and asks the browser", async () => {
    await page.evaluate(() => {
      const event = new Event("beforeinstallprompt");
      window.__installPrompted = 0;
      event.prompt = async () => {
        window.__installPrompted += 1;
      };
      event.userChoice = Promise.resolve({ outcome: "dismissed" });
      window.dispatchEvent(event);
    });
    await page.click(APP_MENU);
    await page.waitForSelector("[data-app-install]", { timeout: 5000 });
    await shot(page, "install-menu-window");
    await page.click("[data-app-install]");
    await page.waitForFunction(() => window.__installPrompted === 1, null, { timeout: 5000 });
    return "the item asks the browser's own install";
  });
  await context.close();
}

// (h) The app menu's rows (A-1126-02; Frank, 26 Nov 2026, 00:09): the hand on every row that does something, every label
// at one left edge, "In the preview pane" only in the pane, its submenu level with its row and beside the menu, and a
// choice there turning the open pane at once.
{
  const { context } = await openContext("menu-rows");
  const page = await context.newPage();
  const rows = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[role="menu"] [role^="menuitem"]')].map((row) => {
        const label = [...row.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim()) ?? row.lastChild;
        const range = document.createRange();
        range.selectNodeContents(label);
        return {
          name: row.textContent.trim(),
          cursor: getComputedStyle(row).cursor,
          disabled: row.hasAttribute("data-disabled"),
          labelLeft: Math.round(range.getBoundingClientRect().left),
        };
      }),
    );
  await kase("menu rows: in the pane, every row shows the hand and starts its label at one edge, with the pane choice", async () => {
    await goto(page, PANEL_URL("light"));
    await appFrame(page, "panel");
    await page.click(APP_MENU);
    await page.waitForSelector("[data-app-pane-view]");
    const list = await rows();
    for (const row of list) check(row.disabled ? row.cursor !== "pointer" : row.cursor === "pointer", `${row.name}: cursor ${row.cursor}`);
    const lefts = new Set(list.map((row) => row.labelLeft));
    check(lefts.size === 1, `labels start at ${[...lefts].join(", ")}: ${JSON.stringify(list)}`);
    await page.hover("[data-app-pane-view]");
    const sub = await page.waitForSelector('[role="menu"] >> text=Now alone');
    await sleep(300);
    const geometry = await page.evaluate(() => {
      const trigger = document.querySelector("[data-app-pane-view]").getBoundingClientRect();
      const menus = [...document.querySelectorAll('[role="menu"]')].map((m) => m.getBoundingClientRect());
      const first = [...document.querySelectorAll('[role="menu"]')].at(-1).querySelector('[role="menuitemradio"]').getBoundingClientRect();
      return { triggerTop: Math.round(trigger.top), firstTop: Math.round(first.top), main: menus[0], sub: menus.at(-1) };
    });
    check(Math.abs(geometry.firstTop - geometry.triggerTop) <= 2, `the submenu's first row is at ${geometry.firstTop}, its row at ${geometry.triggerTop}`);
    const overlaps = geometry.sub.left < geometry.main.right - 1 && geometry.sub.right > geometry.main.left + 1;
    check(!overlaps, `the submenu covers the menu: ${JSON.stringify(geometry)}`);
    await shot(page, "menu-pane-submenu");
    void sub;
    return `${list.length} rows, labels at ${[...lefts][0]}px, submenu level with its row`;
  });
  await kase("menu rows: choosing a tab alone turns the open pane to it at once, and back to the whole app", async () => {
    await page.click('[role="menuitemradio"] >> text=Now alone');
    await page.waitForFunction(() => [...document.querySelectorAll('[role="tab"], button, span')].some((el) => el.textContent.trim() === "Live arc: Now"), null, { timeout: 10000 });
    const { frame } = await appFrame(page, "panel");
    const src = await page.evaluate(() => document.querySelector('[data-app-place="panel"] iframe')?.getAttribute("src"));
    check(src.includes("single=1") && src.includes("tab=now"), `the pane's frame is at ${src}`);
    check((await page.evaluate(() => [...document.querySelectorAll("[data-app-place=panel]")].length)) === 1, "two app tabs are shown");
    await shot(page, "pane-switched-now");
    void frame;
    await page.click(APP_MENU);
    await page.hover("[data-app-pane-view]");
    await page.click('[role="menuitemradio"] >> text=Whole app');
    await page.waitForFunction(() => !document.querySelector('[data-app-place="panel"] iframe')?.getAttribute("src")?.includes("single=1"), null, { timeout: 10000 });
    await appFrame(page, "panel");
    await shot(page, "pane-switched-whole");
    return "whole -> Now alone -> whole, one tab at a time";
  });
  await kase("menu rows: on a page and in a window there is no pane choice", async () => {
    for (const [url, place, name] of [[PAGE_URL, "page", "menu-rows-page"], [WINDOW_URL, "window", "menu-rows-window"]]) {
      await goto(page, url);
      await appFrame(page, place);
      await page.click(APP_MENU);
      await page.waitForSelector("[data-app-full-screen]");
      check((await page.locator("[data-app-pane-view]").count()) === 0, `${place} offers the pane choice`);
      const list = await rows();
      check(new Set(list.map((row) => row.labelLeft)).size === 1, `${place}: labels not at one edge: ${JSON.stringify(list)}`);
      await shot(page, name);
      await page.keyboard.press("Escape");
    }
    return "no pane choice on the page or in the window";
  });
  await context.close();
}

// (f) The app wears Arc's theme where it is open, never the device's (Frank, 25 Nov 2026, 18:56-18:57: on his phone
// Arc is light and the system dark, and Live arc was dark). Each Arc setting against the opposite system setting, in
// the side panel, on a page and in a window, at a phone's size and a desktop's; then a change while it is open.
{
  const DARK_BACKGROUND = "60 3% 14%";
  const LIGHT_BACKGROUND = "60 25% 98%";
  const PHONE = { width: 390, height: 844 };
  const DESKTOP = { width: 1440, height: 900 };
  const urlFor = (place, theme) =>
    place === "panel"
      ? PANEL_URL(theme)
      : place === "page"
        ? PAGE_URL.replace("theme=light", `theme=${theme}`)
        : `${WINDOW_URL}&theme=${theme}`;
  /** What the frame wears, and what the device it runs on says. */
  const worn = (frame) =>
    frame.evaluate(() => ({
      theme: document.documentElement.dataset.theme ?? null,
      background: getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
      deviceDark: matchMedia("(prefers-color-scheme: dark)").matches,
    }));
  const settings = [
    { arc: "light", os: "dark", expect: "light" },
    { arc: "dark", os: "light", expect: "dark" },
    { arc: "system", os: "dark", expect: "dark" },
    { arc: "system", os: "light", expect: "light" },
  ];
  for (const [size, viewport] of [
    ["phone", PHONE],
    ["desktop", DESKTOP],
  ]) {
    for (const { arc, os, expect } of settings) {
      const { context } = await openContext(`theme-${size}-${arc}-${os}`, { viewport, colorScheme: os });
      const page = await context.newPage();
      for (const place of ["panel", "page", "window"]) {
        await kase(`theme ${size}, ${place}: Arc ${arc} on a ${os} device wears ${expect}`, async () => {
          await goto(page, urlFor(place, arc));
          const { frame } = await appFrame(page, place);
          await frame.waitForFunction((want) => document.documentElement.dataset.theme === want, expect, { timeout: 5000 }).catch(() => undefined);
          const now = await worn(frame);
          check(now.deviceDark === (os === "dark"), `the device is not ${os}: ${JSON.stringify(now)}`);
          check(now.theme === expect, `the frame says ${now.theme}, not ${expect}: ${JSON.stringify(now)}`);
          const want = expect === "dark" ? DARK_BACKGROUND : LIGHT_BACKGROUND;
          check(now.background === want, `the frame's background is ${now.background}, not ${want}: ${JSON.stringify(now)}`);
          const wornFromStart = await frame.evaluate(() => window.__themesWorn.slice());
          check(wornFromStart.length === 1 && wornFromStart[0] === expect, `the frame wore ${wornFromStart.join(" -> ")} from its first paint, not ${expect} alone`);
          if (arc !== "system") await shot(page, `theme-${size}-${place}-arc-${arc}-device-${os}`);
          return `${now.theme}, --background ${now.background}`;
        });
      }
      await context.close();
    }
  }
  // A change made in another tab of the same browser: the page hears it (`storage`) and the app follows, no reload.
  {
    const { context } = await openContext("theme-other-tab", { viewport: PHONE, colorScheme: "dark" });
    const page = await context.newPage();
    await kase("theme phone, page: Arc's theme changed in another tab reaches the open app without a reload", async () => {
      await goto(page, urlFor("page", "light"));
      const { frame } = await appFrame(page, "page");
      const loadsBefore = await frame.evaluate(() => performance.timeOrigin);
      const other = await context.newPage();
      await goto(other, `${base}/dev-cards/gallery-app-places.html?place=panel`);
      await other.evaluate((key) => window.localStorage.setItem(key, "dark"), "gallery-app-places-theme");
      await frame.waitForFunction(() => document.documentElement.dataset.theme === "dark", null, { timeout: 5000 });
      const now = await worn(frame);
      check(now.background === DARK_BACKGROUND, `the background is ${now.background}`);
      check((await frame.evaluate(() => performance.timeOrigin)) === loadsBefore, "the app was reloaded");
      await other.close();
      return `light -> ${now.theme} ${now.background}, same document`;
    });
    await context.close();
  }
  // A change while the app is open, on a phone whose system is dark: Arc light, then dark, then light again.
  const { context } = await openContext("theme-switch", { viewport: PHONE, colorScheme: "dark" });
  const page = await context.newPage();
  await kase("theme phone, page: a change of Arc's theme while the app is open is worn at once", async () => {
    await goto(page, urlFor("page", "light"));
    const { frame } = await appFrame(page, "page");
    const seen = [];
    for (const next of ["dark", "light"]) {
      await page.evaluate((mode) => window.__appPlaces.setTheme(mode), next);
      await frame.waitForFunction((want) => document.documentElement.dataset.theme === want, next, { timeout: 5000 });
      const now = await worn(frame);
      check(now.background === (next === "dark" ? DARK_BACKGROUND : LIGHT_BACKGROUND), `after ${next} the background is ${now.background}`);
      seen.push(`${now.theme} ${now.background}`);
    }
    return seen.join(" -> ");
  });
  await context.close();
}

// ---- the page context (Frank, 24 Nov 2026) -------------------------------------------------------------------------

{
  const { context, state } = await openContext("context");
  const page = await context.newPage();
  const DEFAULT = "00000000-0000-0000-0000-000000000000";
  const GARDEN = "project-garden";
  const contextOf = (frame) => frame.evaluate(() => window.PlayerOne.context());
  let frame;

  await kase("context at open: the page's project, agent, chat, theme and language reach the app, and every request carries the project", async () => {
    await goto(page, PANEL_URL("light"));
    ({ frame } = await appFrame(page, "panel"));
    const now = await contextOf(frame);
    check(now && now.projectId === DEFAULT && now.agentId === "main" && now.sessionKey === ROOT, `the app's context is ${JSON.stringify(now)}`);
    check(now.theme === "light" && typeof now.locale === "string" && now.locale.length > 0 && now.person === null, `theme, locale or person is wrong in ${JSON.stringify(now)}`);
    check(state.connectFrames.length >= 1 && state.connectFrames.every((f) => !("project" in f)), "the connect request carries a project");
    check(state.appRequests.length > 0 && state.appRequests.every((r) => r.project === DEFAULT), `a request was not stamped with ${DEFAULT}: ${JSON.stringify(state.appRequests.find((r) => r.project !== DEFAULT))}`);
    check(state.appRequests.some((r) => r.method === "apps.session.context" && r.project === DEFAULT), "the gateway was not told the project when the app connected");
    check(state.appRequests.every((r) => JSON.stringify(r.keys) === JSON.stringify(["id", "method", "params", "project", "type"])), "a request frame has a field beyond id, method, params, project and type");
    return `project ${now.projectId.slice(0, 8)}, agent ${now.agentId}, ${state.appRequests.length} requests stamped`;
  });

  await kase("a project switch: the app hears it, the gateway is told, and the next request carries the new project", async () => {
    const from = state.appRequests.length;
    await page.evaluate((id) => window.__appPlaces.switchProject(id), GARDEN);
    await frame.waitForFunction((id) => window.PlayerOne.context()?.projectId === id, GARDEN, { timeout: 15_000 });
    await sleep(800);
    const after = state.appRequests.slice(from);
    const told = after.find((r) => r.method === "apps.session.context");
    check(told && told.project === GARDEN, `the gateway was told ${JSON.stringify(told)}`);
    check(after.length > 1 && after.every((r) => r.project === GARDEN), `a request after the switch carries ${JSON.stringify(after.find((r) => r.project !== GARDEN))}`);
    check(after.some((r) => r.method === "arc.tree"), "the app did not read again for the new project");
    await shot(page, "context-switched");
    return `${after.length} requests, all ${GARDEN}; the app read the new project's arc`;
  });

  await kase("the app cannot set the project: a project in its params or on its call changes nothing", async () => {
    const from = state.appRequests.length;
    const answers = await frame.evaluate(async () => {
      const gw = await window.PlayerOne.connect();
      const own = await gw.request("journal.query", { project: "project-evil", projectId: "project-evil" });
      const ctx = await gw.request("apps.session.context", { projectId: "project-evil" });
      const mint = await gw.request("apps.session.mint", { source: "arc", name: "arc-live", projectId: "project-evil" });
      return { own: own.ok, ctxCode: ctx.error?.code, mintCode: mint.error?.code, still: window.PlayerOne.context().projectId };
    });
    const after = state.appRequests.slice(from);
    const journal = after.find((r) => r.method === "journal.query" && r.params.project === "project-evil");
    check(journal && journal.project === GARDEN, `the stamp on the app's own project parameter was ${journal?.project}`);
    check(!after.some((r) => r.method === "apps.session.context" && r.params.projectId === "project-evil"), "the app told the gateway a project");
    check(!after.some((r) => r.method === "apps.session.mint"), "the app's mint reached the gateway");
    check(answers.ctxCode === "not_allowed" && answers.mintCode === "not_allowed", `the host answered ${JSON.stringify(answers)}`);
    check(answers.still === GARDEN, `the context became ${answers.still}`);
    return "stamp stays on the host's project; apps.session.* answered not_allowed by the host";
  });

  await context.close();
}

await browser.close();
const failed = results.filter((ok) => !ok).length;
console.log(`console and page errors: ${errors.length}`);
for (const error of errors) console.log(` - ${error}`);
console.log(`${results.length - failed} of ${results.length} cases passed; shots in ${out}`);
process.exitCode = failed || errors.length ? 1 : 0;
