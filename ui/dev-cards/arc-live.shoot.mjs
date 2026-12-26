/**
 * Shots of the live arc app (`runtime/assets/apps/arc-live/`, Pulse) over a sample arc (`arc-live-sample.js`), served
 * with the headers the runtime sends an app (the CSP of `runtime/src/apps/app-csp.ts`, read from that file), so a
 * script or style the policy refuses shows up here as an error. No gateway and no vite: the SDK is a fake over the
 * sample, shaped as `sdk.js` gives it. From `ui/`:
 *
 *   node dev-cards/arc-live.shoot.mjs /path/to/out
 *
 * It writes `arc-live-{page,panel,phone}-{light,dark}.png` (page, side panel and phone widths, the mock-up's three),
 * `arc-live-calm-light.png` (no question for the operator), `arc-live-drop-light.png` (a new entry dropping in) and
 * `arc-live-long-panel.png` (a question, context and fifty choices as long as an agent can write them) and
 * `arc-live-sent-panel.png` (a message and an answer sent under the app's sandbox, which allows no forms),
 * `arc-live-question-{folded,open}-{page,panel}.png` (the sample's formatted question: its list and link, the recommended
 * answer first, "2 more" opened, and "Explain more" pressed), and prints what
 * a person would notice: the layout taken, lanes and marks drawn, the questions on Needs you, sideways scroll, anything
 * on Needs you drawn past its card, and every console error. Meant for a runner (RUN_ON_IMAGE=browser): never on the dev
 * machine. `SAMPLE`, `CLOCK`, `SHOT_TZ`, `AVATARS_FROM`, `MANY`, `ORG_ONLY` and `SHOT_SANS` are described where they are read.
 *
 * Then every page beside Now that has a tab in the row (Organization, and each other page once it is built), opened
 * with `?tab=<id>`: `arc-live-<id>-<width>-<theme>.png` at the page (1440), side panel (420) and phone (390) widths in
 * light and the page width in dark, and `arc-live-<id>-420-light-single.png`, the page alone as a panel of its own
 * (`single=1`). Each prints one line of facts: the tab, whether it shows, whether the row does, sideways scroll and the
 * console errors it raised. `__ui/` files are served from Arc's shipped assets (`runtime/assets/apps/`), as the runtime
 * serves them. A shot that scrolls sideways or logs an error fails the run.
 */
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
// `APP_DIR=<folder>` shoots another copy of the app (an older one, to show what a change fixed).
const appDir = process.env.APP_DIR ? path.resolve(process.env.APP_DIR) : path.resolve(here, "../../runtime/assets/apps/arc-live");
// What the runtime serves under `__ui/` in any app folder (`runtime/src/apps/app-ui-assets.ts`): Arc's shipped org chart.
const shippedDir = path.resolve(here, "../../runtime/assets/apps");
// Arc's scrollbar script, which the page names by its address in the web UI (`ui/public/`).
const SCROLLBAR = "html-preview-scrollbar.js";
const scrollbarFile = path.resolve(here, "../public", SCROLLBAR);
// `SAMPLE=<file>` shoots over another sample with the same globals (a real arc's journal, kept out of the repo).
const sampleFile = process.env.SAMPLE ? path.resolve(process.env.SAMPLE) : path.resolve(here, "arc-live-sample.js");
// Times read as the person reads them: Frank is in Malta (`SHOT_TZ` to change it). `CLOCK=<ISO time>` stands the page's
// clock there, so a real arc's sample shows its own times rather than ones moved to the moment of the shot.
const timezoneId = process.env.SHOT_TZ ?? "Europe/Malta";
const clock = process.env.CLOCK ? new Date(process.env.CLOCK) : null;
// `AVATARS_FROM=<origin>` answers /__avatars__/ from a live gateway (it needs no sign-in); without it the faces fall back
// to their initials, as they do when a picture cannot load.
const avatarsFrom = process.env.AVATARS_FROM ?? "";
// `MANY=<n>` gives the sample's UI division n more chats, so the Organization page shows a crowded division as one node.
const many = Math.max(0, Math.floor(Number(process.env.MANY) || 0));
const out = path.resolve(process.argv[2] ?? "arc-live-shots");
mkdirSync(out, { recursive: true });

// The policy the runtime sends with every app response, from its one owner.
const cspSource = readFileSync(path.resolve(here, "../../runtime/src/apps/app-csp.ts"), "utf8");
const sandbox = /APP_DOCUMENT_SANDBOX = "([^"]+)"/.exec(cspSource)?.[1];
const directives = [...(/APP_DOCUMENT_DIRECTIVES = \[([\s\S]*?)\]/.exec(cspSource)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
if (!sandbox || directives.length < 5) throw new Error("could not read the app CSP from app-csp.ts");
const CSP = [sandbox, ...directives].join("; ");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
const ORIGIN = "http://arc-live.test";

const SHOTS = [
  { name: "page", width: 1440, height: 900, full: true },
  // A page beside the sidebar, and a wide pane: Frank's shots of 25 Nov 2026 15:28 were of both.
  { name: "narrow-page", width: 1024, height: 800, full: true },
  { name: "pane", width: 760, height: 900, full: true },
  { name: "panel", width: 420, height: 900, full: false },
  { name: "phone", width: 390, height: 844, full: false },
];

// Classic scrollbars that take room, as on Windows (Frank's Brave), not the overlay kind a headless browser draws by
// default: a page that scrolls is then narrower than one that does not unless the app keeps the room (scrollbar-gutter).
// Playwright hides scrollbars in a headless browser unless told not to (`--hide-scrollbars` is one of its defaults).
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu", "--disable-features=OverlayScrollbar"], ignoreDefaultArgs: ["--hide-scrollbars"] });
const errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The app at this size and theme over the sample; `query` adds to its address (`tab=organization&single=1`). */
/** `init` (`{ fn, arg }`) runs in the page after the fake SDK is made and before the app starts: a check that answers some reads itself. */
async function open({ width, height, theme, calm, query = "", init = null }) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, deviceScaleFactor: 1, timezoneId });
  const page = await context.newPage();
  // Arc's theme on <html data-theme>, as the runtime's SDK puts it before the first paint (`sdk.js`): the app follows
  // that, not the device's colour scheme, so without it a dark shot is drawn light.
  await page.addInitScript((mode) => {
    const put = () => document.documentElement && document.documentElement.setAttribute("data-theme", mode);
    put();
    document.addEventListener("DOMContentLoaded", put);
  }, theme);
  // `SHOT_SANS=1`: the runner has no Inter and no network, and its sans-serif is a monospace face, so a shot meant for
  // a person (a mockup) draws the app's font stack's place with an ordinary sans instead.
  if (process.env.SHOT_SANS === "1") {
    await page.addInitScript(() => {
      document.addEventListener("DOMContentLoaded", () => {
        const style = document.createElement("style");
        style.textContent = ':root { --font: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif; }';
        document.head.appendChild(style);
      });
    });
  }
  if (clock) await page.clock.setFixedTime(clock);
  page.on("pageerror", (error) => errors.push(`${width}/${theme}: ${String(error).slice(0, 300)}`));
  page.on("console", (message) => {
    // The address a failed load asked for, which the message itself does not name.
    const where = message.location()?.url ? ` (${message.location().url})` : "";
    if (!avatarsFrom && /\/__avatars__\//.test(where) && /status of 404/.test(message.text())) return;
    if (message.type() === "error" || /Content Security Policy/.test(message.text())) errors.push(`${width}/${theme}: ${message.text().slice(0, 300)}${where}`);
  });
  await page.route(`${ORIGIN}/**`, async (route) => {
    const name = new URL(route.request().url()).pathname.replace(/^\/+/, "") || "index.html";
    if (name.startsWith("__avatars__/")) {
      if (!avatarsFrom) return route.fulfill({ status: 404, body: "" });
      try {
        const res = await route.fetch({ url: `${avatarsFrom}/${name}` });
        return route.fulfill({ response: res });
      } catch {
        return route.fulfill({ status: 404, body: "" });
      }
    }
    const file = name === SCROLLBAR ? scrollbarFile : name.startsWith("__ui/") ? path.join(shippedDir, path.basename(name)) : path.join(appDir, path.basename(name));
    try {
      await route.fulfill({ status: 200, body: readFileSync(file), headers: { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream", "Content-Security-Policy": CSP } });
    } catch {
      await route.fulfill({ status: 404, body: "" });
    }
  });
  await page.addInitScript({ path: sampleFile });
  await page.addInitScript(() => {
    window.__layouts = [];
    new MutationObserver((records) => {
      for (const r of records) if (r.attributeName === "data-layout") window.__layouts.push(`${r.target.dataset.layout}@${r.target.clientWidth}/${document.documentElement.clientWidth}/${document.readyState}`);
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-layout"] });
  });
  await page.addInitScript((opts) => {
    const data = window.__arcLiveSample(Date.now(), opts);
    const gw = window.__arcLiveFakeSdk(data);
    // What the page sends (an answer, a message, an ask to explain), kept for the send checks and answered as the
    // gateway does; and what it asks the page to open (a chat, a link).
    const sent = [];
    const opened = [];
    const read = gw.request.bind(gw);
    gw.request = (method, params) => {
      if (method === "chat.send" || method === "operator.respondToRequest" || method === "operator.explainRequest") {
        sent.push([method, params]);
        return Promise.resolve({ ok: true, payload: { ok: true, ...(method === "operator.explainRequest" ? { explained: true } : {}) } });
      }
      return read(method, params);
    };
    gw.open = (kind, ref) => opened.push([kind, ref]);
    window.__arcLive = { data, gw, sent, opened };
    // The records feed's paging, for a check that fakes a list of decisions (A-1126-12): each stamped open or not, then
    // the repo, open and order asked for, then the page from offset, with the total and each repo's count it kept.
    // A task is stamped with its section, counted by section and division, and kept by section, ids and words (A-1126-23).
    const FILED = { open: "open", active: "open", "in progress": "open", waiting: "waiting", blocked: "blocked", done: "done", completed: "done" };
    window.__feed = (all, params) => {
      let items = all.map((d) => (d.kind === "task" ? { ...d, section: d.section || FILED[String(d.status || "")] || "open" } : { ...d, open: typeof d.open === "boolean" ? d.open : ["open", "proposed", "pending", "draft", "undecided"].includes(String(d.status || "")) }));
      if (params.repo) items = items.filter((d) => d.source && d.source.repo === params.repo);
      if (typeof params.open === "boolean") items = items.filter((d) => d.open === params.open);
      const divisions = {};
      items.forEach((d) => {
        divisions[d.division || ""] = (divisions[d.division || ""] || 0) + 1;
      });
      const words = String(params.text || "").trim().toLowerCase();
      if (params.division) items = items.filter((d) => d.division === params.division);
      if (Array.isArray(params.ids)) items = items.filter((d) => params.ids.includes(d.id));
      if (words) items = items.filter((d) => [d.title, d.owner, d.id].some((t) => String(t || "").toLowerCase().includes(words)));
      const sections = { open: 0, waiting: 0, blocked: 0, done: 0 };
      items.forEach((d) => {
        if (d.section) sections[d.section] += 1;
      });
      if (Array.isArray(params.section)) items = items.filter((d) => params.section.includes(d.section));
      if (params.order === "newest") items = items.slice().sort((a, b) => (a.date === b.date ? String(a.id).localeCompare(String(b.id)) : !a.date ? 1 : !b.date ? -1 : b.date.localeCompare(a.date)));
      const totals = {};
      items.forEach((d) => {
        if (d.source) totals[d.source.repo] = (totals[d.source.repo] || 0) + 1;
      });
      const offset = params.offset || 0;
      const limit = params.limit || 200;
      return Promise.resolve({ ok: true, payload: { ok: true, items: items.slice(offset, offset + limit), total: items.length, totals, truncated: items.length > offset + limit, divisions, ...(params.kind === "task" ? { sections } : {}) } });
    };
    window.PlayerOne = Object.freeze({
      instanceId: "shots",
      connect: () => Promise.resolve(gw),
      context: () => ({ projectId: "proj-1", sessionKey: "agent:main:main", person: { id: "op-1", name: "Alex Morgan" } }),
    });
  }, { calm, many });
  if (init) await page.addInitScript(init.fn, init.arg);
  await page.goto(`${ORIGIN}/index.html?chat=${encodeURIComponent("agent:main:main")}${query ? `&${query}` : ""}`, { waitUntil: "load" });
  // Drawn once the arc is read, on Now's page whether or not it is the one shown.
  await page.waitForSelector(".lane", { state: "attached", timeout: 20_000 });
  await sleep(700);
  return { context, page };
}

/** Shots that scrolled sideways: a page that is wider than its window is a failed shot, as a console error is. */
const sideways = [];
/** Now shots whose parts left a hole in their column, or reached past their card's or the page's edge. */
const badLayouts = [];

// `ORG_ONLY=1` shoots the Organization page alone, at each width, and its detail: for a sample of a real arc, which
// holds no questions for the send checks below.
if (process.env.ORG_ONLY === "1") {
  // `ORG_WIDTHS=1440,390` keeps only those widths; `ORG_DETAIL=<name>` opens that division's detail, not the first's.
  const widths = (process.env.ORG_WIDTHS ?? "").split(",").filter(Boolean).map(Number);
  for (const shot of [
    { width: 1440, height: 900, theme: "light", full: true },
    { width: 1440, height: 900, theme: "dark", full: true },
    { width: 820, height: 900, theme: "light", full: true },
    { width: 820, height: 900, theme: "dark", full: true },
    { width: 420, height: 900, theme: "light", full: true },
    { width: 390, height: 844, theme: "light", full: false },
    { width: 390, height: 844, theme: "dark", full: false },
  ].filter((shot) => !widths.length || widths.includes(shot.width))) {
    const errorsBefore = errors.length;
    const { context, page } = await open({ width: shot.width, height: shot.height, theme: shot.theme, calm: false, query: "tab=organization" });
    await sleep(900);
    const file = `arc-live-organization-${shot.width}-${shot.theme}.png`;
    await page.screenshot({ path: path.join(out, file), fullPage: shot.full });
    console.log(JSON.stringify(await tabFacts(page, "organization", file, errorsBefore)));
    await orgDiagram(page, file, shot);
    await context.close();
  }
  await browser.close();
  console.log(errors.length ? `ERRORS (${errors.length}):\n${errors.join("\n")}` : "no console errors");
  console.log(sideways.length ? `SIDEWAYS: ${sideways.join(", ")}` : "nothing scrolls sideways");
  process.exit(errors.length || sideways.length ? 1 : 0);
}

// `ACTIVITY_FEED_ONLY=1` shoots Live arc's Activity tab at 1280×800 light & dark (collapsed and expanded) plus 390×844,
// and verifies fixed 24px collapsed line height, zero horizontal overflow, scroll-hold, expand reveal, and "Show everything".
if (process.env.ACTIVITY_FEED_ONLY === "1") {
  const initFeed = () => {
    const { gw, data } = window.__arcLive;
    const read = gw.request;
    const day = (back) => {
      const d = new Date();
      d.setDate(d.getDate() - back);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    const hmAgo = (mins) => {
      const d = new Date(Date.now() - mins * 60000);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    const filedDecisions = data.filedDecisions || [
      { id: "D-1215-control-centre", kind: "decision", title: "Live arc is the control centre", status: "decided", owner: `Alex (${hmAgo(3)}, through Lead)`, division: "ui-0f868447db37", date: day(0), summary: "Inbox and activity live together in Live arc.", file: "ui/decisions/D-1215.md", url: "", replaces: [], replacedBy: [] },
      { id: "D-1214-voice-guard", kind: "decision", title: "Voice request origin preserved through dispatch", status: "decided", owner: "Ops lead (23:45)", division: "platform-7a3b91c2", date: day(1), summary: "Subagent turns keep their live voice origin.", file: "platform/decisions/D-1214.md", url: "", replaces: [], replacedBy: [] },
    ];
    const filedTasks = data.filedTasks || [
      { id: "cache", kind: "task", title: "Dev host build cache cleanup", status: "open", owner: "Daedalus", division: "platform-7a3b91c2", date: day(0), summary: "Trim build cache before the dev build.", file: "platform/tasks/cache.md", section: "running" },
      { id: "restore", kind: "task", title: "Docker live-restore verification", status: "done", owner: "Daedalus", division: "platform-7a3b91c2", date: day(0), summary: "Verify container survival across reloads.", file: "platform/tasks/restore.md", section: "done" },
    ];
    gw.request = (method, params) => {
      if (method === "arc.records.list") return window.__feed(params.kind === "decision" ? filedDecisions : filedTasks, params);
      return read(method, params);
    };
  };
  for (const theme of ["light", "dark"]) {
    const errorsBefore = errors.length;
    const { context, page } = await open({ width: 1280, height: 800, theme, calm: false, query: "tab=activity", init: { fn: initFeed, arg: null } });
    await sleep(700);
    const collapsed = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("#panel-activity .act-f-row")];
      const lineHeights = rows.map((r) => Math.round(r.querySelector(".act-f-line").getBoundingClientRect().height));
      const badLineHeights = lineHeights.filter((h) => h !== 24);
      const sw = document.getElementById("act-show-everything");
      return {
        rows: rows.length,
        days: document.querySelectorAll("#panel-activity .act-f-day").length,
        badLineHeights,
        switchOff: sw?.getAttribute("aria-checked") === "false",
        filtersHidden: document.querySelector("#panel-activity .act-filters")?.hidden === true,
        sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
    await page.screenshot({ path: path.join(out, `01-activity-feed-${theme}.png`), fullPage: false });
    if (collapsed.sideways) sideways.push(`01-activity-feed-${theme}.png`);
    const expanded = await page.evaluate(async () => {
      const buttons = [...document.querySelectorAll("#panel-activity .act-f-more")].filter((b) => !b.hidden);
      buttons.slice(0, 4).forEach((b) => b.click());
      await new Promise((r) => setTimeout(r, 350));
      const openDetails = [...document.querySelectorAll("#panel-activity .act-f-detail-wrap")].filter((d) => !d.hidden).map((d) => d.textContent);
      return { expandedCount: openDetails.length, openDetails: openDetails.slice(0, 4), sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth };
    });
    await page.screenshot({ path: path.join(out, `02-activity-feed-expanded-${theme}.png`), fullPage: false });
    if (expanded.sideways) sideways.push(`02-activity-feed-expanded-${theme}.png`);

    // Check scroll-hold & "Show everything" switch on light pass.
    let extra = {};
    if (theme === "light") {
      extra = await page.evaluate(async () => {
        // Scroll down and emit a new journal entry → must hold behind pill!
        window.scrollTo(0, 200);
        const before = document.querySelectorAll("#panel-activity .act-f-row").length;
        const { data, gw } = window.__arcLive;
        const now = Date.now();
        data.entries.unshift({ id: 99901, at: now, who: "Arc lead", sessionKey: "agent:main:arc", rootKey: "agent:main:main", role: "manager", kind: "status", scale: "task", urgency: "notable", status: "active", taskId: "scroll-probe", headline: "Scroll hold check task", note: "Probe.", files: [], divisions: [], runtime: false, currentStatus: null });
        gw.emit("arc.changed", { what: "journal", rootKey: "agent:main:main", sessionKey: "agent:main:arc", divisionIds: [], entry: {}, ts: now });
        await new Promise((r) => setTimeout(r, 700));
        const duringScroll = document.querySelectorAll("#panel-activity .act-f-row").length;
        const pill = document.querySelector("#panel-activity .held-pill");
        const pillShown = pill ? !pill.hidden : false;
        const pillText = pill ? pill.textContent : "";
        if (pill && !pill.hidden) pill.click();
        await new Promise((r) => setTimeout(r, 200));
        const afterPill = document.querySelectorAll("#panel-activity .act-f-row").length;
        // Toggle Show everything ON then OFF
        const sw = document.getElementById("act-show-everything");
        sw.click();
        await new Promise((r) => setTimeout(r, 500));
        const logRows = document.querySelectorAll("#panel-activity .act-row").length;
        const filtersVisible = document.querySelector("#panel-activity .act-filters")?.hidden === false;
        sw.click();
        await new Promise((r) => setTimeout(r, 500));
        return { scrollY: Math.round(window.scrollY), before, duringScroll, pillShown, pillText, afterPill, logRows, filtersVisible };
      });
    }
    const ok = collapsed.rows > 0 && collapsed.badLineHeights.length === 0 && collapsed.switchOff && collapsed.filtersHidden && !collapsed.sideways && !expanded.sideways && expanded.expandedCount > 0 && errors.length === errorsBefore;
    console.log(JSON.stringify({ check: `activity-feed-1280-${theme}`, collapsed, expanded, extra, errors: errors.length - errorsBefore, ok }));
    if (!ok) errors.push(`activity feed 1280/${theme} check failed`);
    await context.close();
  }
  // Narrow 390px phone check
  {
    const { context, page } = await open({ width: 390, height: 844, theme: "light", calm: false, query: "tab=activity", init: { fn: initFeed, arg: null } });
    await sleep(600);
    const narrow = await page.evaluate(() => ({
      rows: document.querySelectorAll("#panel-activity .act-f-row").length,
      sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    }));
    await page.screenshot({ path: path.join(out, "03-activity-feed-390-light.png"), fullPage: false });
    if (narrow.sideways) sideways.push("03-activity-feed-390-light.png");
    console.log(JSON.stringify({ check: "activity-feed-390-light", ...narrow, ok: narrow.rows > 0 && !narrow.sideways }));
    await context.close();
  }
  await browser.close();
  console.log(errors.length ? `ERRORS (${errors.length}):\n${errors.join("\n")}` : "no console errors");
  console.log(sideways.length ? `SIDEWAYS: ${sideways.join(", ")}` : "nothing scrolls sideways");
  process.exit(errors.length || sideways.length ? 1 : 0);
}

/**
 * How Now's parts sit, run in the page (Frank, 25 Nov 2026 15:28: "the columns and rows are badly organized"): each
 * column's parts in order with the room between them (`holes`: more than the one gap), the order they read in, and
 * what reaches past its card's edge or the stage's (`cut`). Both must be empty.
 */
function nowLayout() {
  const stage = document.getElementById("stage");
  const box = (el) => el.getBoundingClientRect();
  const drawn = (el) => el.getClientRects().length > 0 && box(el).height > 0;
  const columns = stage.dataset.layout === "one" ? [stage] : [...stage.children];
  const gap = parseFloat(getComputedStyle(columns[0]).rowGap) || 0;
  const holes = [];
  const order = columns.map((col) => {
    const parts = [...col.children].filter(drawn);
    parts.slice(1).forEach((part, i) => {
      const room = box(part).top - box(parts[i]).bottom;
      if (room > gap + 1) holes.push(`${parts[i].className} > ${part.className}: ${Math.round(room)}px`);
    });
    return parts.map((part) => part.className.replace(/^a-/, ""));
  });
  const edge = box(stage);
  const cut = [];
  for (const card of stage.querySelectorAll(".sec, .nd-card")) {
    if (!drawn(card)) continue;
    const c = box(card);
    if (c.left < edge.left - 0.5 || c.right > edge.right + 0.5) cut.push(`${card.className} past the page`);
    for (const el of card.querySelectorAll("input, textarea, button, .ans-other, h2, h3, p")) {
      if (!drawn(el)) continue;
      const e = box(el);
      if (e.left < c.left - 0.5 || e.right > c.right + 0.5) cut.push(`${el.tagName.toLowerCase()}.${String(el.className).split(" ").join(".")} in ${card.className}`);
    }
  }
  return { order, holes, cut: cut.slice(0, 6) };
}

async function facts(page, shot) {
  const found = await page.evaluate((name) => ({
    shot: name,
    layout: document.getElementById("stage").dataset.layout,
    title: document.getElementById("arc-title").textContent,
    lanes: document.querySelectorAll(".lanes .lane").length,
    marks: document.querySelectorAll(".mk").length,
    threads: document.querySelectorAll(".th").length,
    needs: document.querySelectorAll(".ni").length,
    running: document.querySelectorAll(".rr").length,
    feed: document.querySelectorAll(".fe, .feed, .lt2").length,
    // Every layout the page took since it loaded: more than one change means it flapped.
    layouts: window.__layouts.join(">"),
    sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    // What reaches past the window's right edge, so a sideways shot says where to look.
    past: (document.documentElement.scrollWidth > document.documentElement.clientWidth ? [...document.querySelectorAll("body *")] : [])
      .filter((el) => el.getBoundingClientRect().right > document.documentElement.clientWidth + 1 && el.getClientRects().length)
      .slice(0, 4)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(" ").join(".")}`),
  }), shot);
  if (found.sideways) sideways.push(shot);
  // Run in the page: the function is sent there as its source.
  return { ...found, ...(await page.evaluate(nowLayout)) };
}

for (const theme of ["light", "dark"]) {
  for (const shot of SHOTS) {
    const { context, page } = await open({ width: shot.width, height: shot.height, theme, calm: false });
    const file = `arc-live-${shot.name}-${theme}.png`;
    await page.screenshot({ path: path.join(out, file), fullPage: shot.full });
    if (!shot.full) await page.screenshot({ path: path.join(out, `arc-live-${shot.name}-${theme}-full.png`), fullPage: true });
    const found = await facts(page, file);
    if (found.holes.length || found.cut.length) badLayouts.push(file);
    console.log(JSON.stringify(found));
    await context.close();
  }
}

{
  const { context, page } = await open({ width: 1440, height: 900, theme: "light", calm: true });
  await page.screenshot({ path: path.join(out, "arc-live-calm-light.png"), fullPage: true });
  console.log(JSON.stringify(await facts(page, "arc-live-calm-light.png")));
  await context.close();
}

{
  // A new entry arrives: the arc changes, the app reads again, and the entry drops into its lane.
  const { context, page } = await open({ width: 1440, height: 900, theme: "light", calm: false });
  await page.evaluate(() => {
    const { data, gw } = window.__arcLive;
    const top = data.entries[0];
    data.entries.unshift({ ...top, id: 999, at: Date.now(), status: "completed", note: "Mockup B is open: the living map", sessionKey: "agent:main:designer", who: "Design worker", divisions: ["ui-0f868447db37"], taskId: "mock-b", runtime: false });
    gw.emit("arc.changed", { what: "journal", rootKey: "agent:main:main", sessionKey: "agent:main:designer", divisionIds: [], entry: {}, ts: Date.now() });
  });
  await sleep(560);
  const dropped = await page.evaluate(() => document.querySelectorAll(".mk.new").length);
  await page.screenshot({ path: path.join(out, "arc-live-drop-light.png"), fullPage: false });
  console.log(JSON.stringify({ shot: "arc-live-drop-light.png", dropped }));
  await context.close();
}

{
  // Many held up (the Arc lead, 25 Nov 2026 16:36: 14 on mai): the newest six show, and a counted "N more" opens the
  // rest in place, then "Show fewer" folds them again.
  const { context, page } = await open({ width: 1440, height: 900, theme: "light", calm: false });
  await page.evaluate(() => {
    const { data, gw } = window.__arcLive;
    const first = data.waiting.items[0];
    for (let i = 0; i < 11; i += 1) data.waiting.items.push({ ...first, id: 9000 + i, taskId: `held-${i}`, note: `Held task ${i + 1}.`, since: Date.now() - (i + 40) * 60_000 });
    gw.emit("arc.changed", { what: "journal", rootKey: "agent:main:main", sessionKey: first.sessionKey, divisionIds: [], entry: {}, ts: Date.now() });
  });
  await sleep(1000);
  const count = () => page.evaluate(() => {
    const fold = document.querySelector(".xr-fold");
    const sec = fold.closest(".sec");
    return { rows: sec.querySelectorAll(".xr").length, fold: fold.hidden ? null : fold.textContent, total: sec.querySelector("h2 small").textContent };
  });
  const folded = await count();
  await page.screenshot({ path: path.join(out, "arc-live-holds-folded-light.png"), fullPage: true });
  await page.click(".xr-fold");
  await sleep(500);
  const opened = await count();
  await page.screenshot({ path: path.join(out, "arc-live-holds-open-light.png"), fullPage: true });
  await page.click(".xr-fold");
  await sleep(500);
  const again = await count();
  const ok = folded.rows === 6 && opened.rows === Number(folded.total) && again.rows === 6 && opened.fold === "Show fewer" && folded.fold === `${Number(folded.total) - 6} more`;
  console.log(JSON.stringify({ check: "holds-fold", folded, opened, again, ok }));
  if (!ok) errors.push(`holds fold: ${JSON.stringify({ folded, opened, again })}`);
  await context.close();
}

{
  // The real shape on mai (the Arc lead, 25 Nov 2026 17:58): the files hold thousands of decisions and the journal of
  // a week a thousand entries, and Settled 1018 left the frame blank for minutes. The records method answers the
  // newest first up to the limit asked (its most is 1000) and says when there are more; the journal answers 1100
  // entries, a hundred of them decisions said twice. Decisions must paint in under a second with 24 rows.
  const { context, page } = await open({ width: 1440, height: 900, theme: "light", calm: false });
  const found = await page.evaluate(async () => {
    const { gw } = window.__arcLive;
    const read = gw.request;
    const day = (i) => new Date(Date.UTC(2026, 10, 25) - Math.floor(i / 3) * 86400000).toISOString().slice(0, 10);
    const filed = Array.from({ length: 3000 }, (_, i) => ({ id: `D-${(0x10000000 + i).toString(16)}`, kind: "decision", title: `Filed decision ${i + 1}`, status: "decided", owner: null, division: "ui-0f868447db37", date: day(i), summary: "", file: `ui/decisions/${i}.md`, url: "", replaces: [], replacedBy: [] }));
    const root = "agent:main:main";
    const entries = Array.from({ length: 1100 }, (_, i) => ({ id: 50000 + i, at: Date.now() - i * 9 * 60000, who: "Arc lead", sessionKey: root, rootKey: root, arc: root, kind: i % 2 ? "status" : "event", scale: "task", urgency: "routine", status: "active", taskId: `t-${i}`, note: i % 11 === 0 ? `Decided: rule ${Math.floor(i / 22)} holds. Said again.` : i % 7 === 0 ? `Frank 14:${String(i % 60).padStart(2, "0")} (direct): agreed, rule ${i}.` : `Working on step ${i}.`, divisions: [], runtime: false }));
    gw.request = (method, params) => {
      if (method === "arc.records.list") return window.__feed(params.kind === "decision" ? filed : [], params);
      if (method === "journal.query" && params.scope === "tree" && params.history === true && params.runtime !== true && params.limit === 100 && !params.taskId) return Promise.resolve({ ok: true, payload: { ok: true, entries, nextCursor: null } });
      return read(method, params);
    };
    const t0 = performance.now();
    document.getElementById("tab-decisions").click();
    const settled = () => document.querySelectorAll('#panel-decisions .rc-sec[data-section="settled"] .rc');
    while (!settled().length && performance.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const ms = Math.round(performance.now() - t0);
    // The journal's read lands after the files' and sorts its decisions in: rows leaving and coming overlap for a
    // moment, so the rows are counted once that has settled.
    await new Promise((r) => setTimeout(r, 1500));
    const fold = document.querySelector('#panel-decisions .rc-sec[data-section="settled"] .rc-fold');
    const titles = [...settled()].map((row) => row.querySelector(".rc-title")?.textContent);
    return { ms, rows: settled().length, count: document.querySelector('#panel-decisions .rc-sec[data-section="settled"] .rc-n')?.textContent ?? null, fold: fold && !fold.hidden ? fold.textContent : null, twice: titles.length - new Set(titles).size };
  });
  const ok = found.ms < 1000 && found.rows > 0 && found.rows <= 24 && found.twice === 0;
  console.log(JSON.stringify({ check: "decisions-many", ...found, ok }));
  if (!ok) errors.push(`decisions with thousands filed: ${JSON.stringify(found)}`);
  await page.screenshot({ path: path.join(out, "arc-live-decisions-many-light.png"), fullPage: false });
  await context.close();
}

{
  // Filed decisions in Activity (A-1125-47, Frank 25 Nov 2026: Arc adds a short Activity line by itself when a decision
  // file is added, so nobody writes a decision twice). The tab reads the decision files through the records feed and
  // draws a line for each in the day its file is dated, ahead of that day's entries; a line is the way to that decision
  // on the Decisions page, which opens it. EXPECT_ACTIVITY_DECISIONS=0 records an older copy's facts without failing the run.
  const init = () => {
    const { gw } = window.__arcLive;
    const read = gw.request;
    const day = (back) => {
      const d = new Date();
      d.setDate(d.getDate() - back);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    const filed = [
      { id: "D-3a7c1e5b", kind: "decision", title: "Cards are checked in a real browser before anyone shows them", status: "decided", owner: "Alex (09:30, through the Arc lead)", division: "ui-0f868447db37", date: day(0), summary: "A screenshot goes with every UI change.", file: "ui/decisions/D-3a7c1e5b.md", url: "", replaces: [], replacedBy: [] },
      { id: "D-5b2e9c4d", kind: "decision", title: "Questions for the operator go on Now at once", status: "decided", owner: "Arc lead (08:15)", division: "arc-2b7c91d4", date: day(0), summary: "", file: "arc/decisions/D-5b2e9c4d.md", url: "", replaces: [], replacedBy: [] },
      { id: "D-7d4f2a6e", kind: "decision", title: "Which host serves the launch site", status: "open", owner: null, division: "platform-7a3b91c2", date: day(1), summary: "", file: "platform/decisions/D-7d4f2a6e.md", url: "", replaces: [], replacedBy: [] },
    ];
    gw.request = (method, params) => (method === "arc.records.list" ? window.__feed(params.kind === "decision" ? filed : [], params) : read(method, params));
  };
  for (const [width, theme] of [[1440, "light"], [420, "light"]]) {
    const { context, page } = await open({ width, height: 900, theme, calm: false, query: "tab=activity", init: { fn: init, arg: null } });
    const found = await page.evaluate(async () => {
      const lines = () => [...document.querySelectorAll("#panel-activity .act-f-row")].filter((row) => row.querySelector(".act-f-verb")?.textContent === "decided");
      const t0 = performance.now();
      while (lines().length < 2 && performance.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 400));
      return {
        lines: lines().map((row) => ({ title: row.querySelector(".act-f-title")?.textContent, who: row.querySelector(".act-f-who")?.textContent, verb: row.querySelector(".act-f-verb")?.textContent })),
      };
    });
    await page.screenshot({ path: path.join(out, `arc-live-activity-decisions-${width}-${theme}.png`), fullPage: false });
    const opened = await page.evaluate(async () => {
      const row = [...document.querySelectorAll("#panel-activity .act-f-row")].find((r) => r.querySelector(".act-f-title")?.textContent === "Cards are checked in a real browser before anyone shows them");
      row?.querySelector(".act-f-title")?.click();
      await new Promise((r) => setTimeout(r, 900));
      const decRow = [...document.querySelectorAll("#panel-decisions .rc")].find((r) => r.querySelector(".rc-title")?.textContent === "Cards are checked in a real browser before anyone shows them");
      return { decisionsShown: document.getElementById("tab-decisions")?.getAttribute("aria-selected") === "true", rowOpen: decRow?.querySelector(".xr-more")?.getAttribute("aria-expanded") === "true" };
    });
    await page.screenshot({ path: path.join(out, `arc-live-activity-decisions-opened-${width}-${theme}.png`), fullPage: false });
    const ok = found.lines.length === 2 && found.lines.some((line) => line.who === "You" && line.verb === "decided") && opened.decisionsShown && opened.rowOpen;
    console.log(JSON.stringify({ check: `activity-decisions-${width}-${theme}`, ...found, ...opened, ok }));
    if (!ok && process.env.EXPECT_ACTIVITY_DECISIONS !== "0") errors.push(`activity decisions at ${width}/${theme}: ${JSON.stringify({ found, opened })}`);
    await context.close();
  }
}

{
  // A running card swaps while the page is open (Frank, 25 Nov 2026 17:17: "the 'blocked and hold' list below jumps up
  // and down"). One of the six cards' chats stops and an idle chat starts and speaks now: it takes the leaving card's
  // slot. Blocked and on hold's heading is read on every frame from the read before until the cross-fade has ended, and
  // must not move, nor may the slots change in number.
  for (const width of [1440, 420]) {
    const { context, page } = await open({ width, height: 900, theme: "light", calm: false });
    const found = await page.evaluate(async () => {
      const { data, gw } = window.__arcLive;
      const heading = [...document.querySelectorAll(".sec h2")].find((h2) => h2.firstChild?.textContent === "Blocked and on hold");
      // The cards on show, in slots or (main's app) straight in the grid; a card fading in over another is not yet one.
      const cards = () => [...document.querySelectorAll(".rows .rr:not(.rr-over)")].map((card) => card.getAttribute("aria-label"));
      const before = cards();
      const sessions = data.tree.sessions;
      const leaving = sessions.find((s) => s.state === "running" && !s.halted && before.length && s.title && before.includes(s.title));
      const idle = sessions.find((s) => s.state !== "running" && s.title && !before.includes(s.title));
      if (!leaving || !idle) return { skipped: true, before };
      leaving.state = "done";
      idle.state = "running";
      idle.lastActiveAt = new Date().toISOString();
      // Starting work: no finished entry of its own to say it is done.
      idle.latestEntry = null;
      const ys = [];
      // The page reads again a moment after the change, then the cards cross-fade: three seconds covers both.
      const until = performance.now() + 3000;
      const frames = new Promise((resolve) => {
        const step = () => {
          ys.push(Math.round(heading.getBoundingClientRect().top * 10) / 10);
          if (performance.now() < until) requestAnimationFrame(step);
          else resolve();
        };
        requestAnimationFrame(step);
      });
      gw.emit("arc.changed", { what: "session", sessionKey: idle.key, reason: "run" });
      await frames;
      return { left: leaving.title, came: idle.title, before, after: cards(), frames: ys.length, ys: [...new Set(ys)] };
    });
    const ok = !found.skipped && found.ys.length === 1 && found.after.length === found.before.length && found.after.includes(found.came) && !found.after.includes(found.left);
    console.log(JSON.stringify({ check: `running-swap-${width}`, ...found, ok }));
    if (!ok) errors.push(`running swap at ${width}: ${JSON.stringify(found)}`);
    await context.close();
  }
}

{
  // A lead's row on Chats, as Frank saw one on 26 Nov 2026 00:17: active now, its latest entry finished hours ago, a
  // task of its own still waiting, and under it two chats of one name, one of them finished, and one that failed. Its
  // pill, the open part's "What waits" and entry heading, and the chats under it must agree and read plainly.
  for (const width of [1440, 420]) {
    const { context, page } = await open({ width, height: 900, theme: "light", calm: false, query: "tab=chats" });
    const found = await page.evaluate(async () => {
      const { data, gw } = window.__arcLive;
      const now = Date.now();
      const sessions = data.tree.sessions;
      const lead = sessions.find((s) => s.key === "agent:main:company");
      // The dev-card sample's Company lead; another sample (a real arc's) has none, and the check is the sample's.
      if (!lead) return { skipped: true };
      lead.state = "done";
      lead.lastActiveAt = new Date(now - 60000).toISOString();
      lead.latestEntry = { id: 7001, at: now - 4 * 3600000, kind: "status", status: "completed", taskId: "notes", note: "Release notes filed and linked from the launch page." };
      const kid = (key, title, state, minAgo, latestEntry) => ({ ...lead, key: `agent:main:${key}`, parentKey: lead.key, depth: 2, title, label: null, role: "worker", state, leads: [], statusLine: null, lastActiveAt: new Date(now - minAgo * 60000).toISOString(), latestEntry });
      sessions.push(
        kid("gemini-new", "Gemini live check", "running", 2, null),
        kid("gemini-old", "Gemini live check", "done", 190, { id: 7002, at: now - 190 * 60000, kind: "status", status: "completed", taskId: "g1", note: "Checked." }),
        kid("helper-old", "Old helper", "failed", 300, null),
      );
      data.waiting.items.push({ id: 7003, sessionKey: lead.key, taskId: "go", status: "waiting", note: "Waiting on the operator's go for the release.", since: now - 3 * 3600000, label: "Company manager", divisionId: null });
      gw.emit("arc.changed", { what: "session", sessionKey: lead.key, reason: "run" });
      await new Promise((r) => setTimeout(r, 1500));
      const row = [...document.querySelectorAll(".ch-row")].find((r) => r.querySelector(".ch-nt")?.textContent === "Company");
      if (!row) return { row: false };
      row.querySelector('.ch-more, [aria-expanded][aria-controls]')?.click();
      await new Promise((r) => setTimeout(r, 600));
      row.scrollIntoView({ block: "start" });
      const kids = () => [...row.querySelectorAll(".ch-kids li")].map((li) => li.textContent);
      const result = {
        row: true,
        pill: row.querySelector(".ch-run")?.textContent,
        waits: [...row.querySelectorAll(".ch-wl li")].map((li) => li.textContent),
        heading: row.querySelector(".ch-dl")?.textContent,
        entry: row.querySelector(".ch-dm")?.textContent,
        kids: kids(),
      };
      row.querySelector(".ch-kfold")?.click();
      result.opened = kids();
      // One chat a line, each with how it stands: the lines all start at one edge.
      result.columns = new Set([...row.querySelectorAll(".ch-kids li")].map((li) => Math.round(li.getBoundingClientRect().left))).size;
      row.querySelector(".ch-kfold")?.click();
      const box = row.getBoundingClientRect();
      result.past = [...row.querySelectorAll("*")].filter((el) => el.getClientRects().length && el.getBoundingClientRect().right > box.right + 0.5).length;
      return result;
    });
    const ok = found.skipped || (found.row && found.pill === "Waiting" && found.waits.length === 1 && /^Latest journal entry, 4 h ago$/.test(found.heading) && found.entry === "Finished" && found.kids.length === 2 && /^Gemini live check · .+ · running$/.test(found.kids[0]) && found.kids[1] === "2 more" && found.opened.length === 4 && found.opened[3] === "Show fewer" && found.columns === 1 && found.past === 0);
    console.log(JSON.stringify({ check: `chats-lead-row-${width}`, ...found, ok }));
    if (!ok) errors.push(`chats lead row at ${width}: ${JSON.stringify(found)}`);
    await page.screenshot({ path: path.join(out, `arc-live-chats-lead-row-${width}-light.png`), fullPage: false });
    await context.close();
  }
}

{
  // Decisions from two record repos, the arc's and the company's (Frank, 26 Nov 2026 01:33: "can we group them please
  // (tabs)"): All first, then each repo by name and count; the Company tab shows only the company's.
  for (const width of [1440, 420]) {
    const { context, page } = await open({ width, height: 900, theme: "light", calm: false });
    const found = await page.evaluate(async () => {
      const { gw } = window.__arcLive;
      const read = gw.request;
      const day = (i) => new Date(Date.UTC(2026, 10, 26) - Math.floor(i / 2) * 86400000).toISOString().slice(0, 10);
      const rec = (i, repo, name, prefix) => ({ id: `D-${(0x20000000 + i).toString(16)}${prefix}`, kind: "decision", title: `${name} decision ${i + 1}`, status: "decided", owner: "Frank", division: name === "Company" ? "org-abcdef012345" : "arc-abcdef012345", date: day(i), summary: "", file: `${i}.md`, url: `https://github.com/${repo}/blob/HEAD/${i}.md`, replaces: [], replacedBy: [], source: { repo, name } });
      const items = [...Array.from({ length: 60 }, (_, i) => rec(i, "example-org/arc-records", "Arc", "a")), ...Array.from({ length: 12 }, (_, i) => rec(i, "example-org/company-records", "Company", "c"))];
      // The feed pages them: All reads the newest 24 of both, a repo's tab that repo's newest 24 (A-1126-12).
      const reads = [];
      gw.request = (method, params) => {
        if (method !== "arc.records.list") return read(method, params);
        reads.push(params);
        return window.__feed(params.kind === "decision" ? items : [], params);
      };
      window.__decisionReads = reads;
      document.getElementById("tab-decisions").click();
      await new Promise((r) => setTimeout(r, 1500));
      const tabs = () => [...document.querySelectorAll("#panel-decisions .rc-srcs [role='tab']")];
      const titles = () => [...document.querySelectorAll('#panel-decisions .rc-sec[data-section="settled"] .rc .rc-title')].map((t) => t.textContent);
      const all = { tabs: tabs().map((t) => t.textContent), rows: titles().length };
      tabs().find((t) => /^Company/.test(t.textContent))?.click();
      await new Promise((r) => setTimeout(r, 600));
      const company = { rows: titles().length, allCompany: titles().every((t) => /^Company /.test(t)), selected: tabs().map((t) => t.getAttribute("aria-selected")) };
      const row = document.querySelector("#panel-decisions .rc-srcs").getBoundingClientRect();
      const most = Math.max(...window.__decisionReads.filter((p) => p.open === false).map((p) => p.limit));
      return { all, company, most, past: [...document.querySelectorAll("#panel-decisions .rc-srcs *")].filter((el) => el.getBoundingClientRect().right > Math.max(row.right, document.documentElement.clientWidth) + 0.5).length };
    });
    // All also counts any decision the sample's journal adds, so only its place and name are fixed; no settled read
    // asks for more than it draws.
    const ok = /^All \d+$/.test(found.all.tabs[0] || "") && found.all.tabs.slice(1).join("|") === "Arc 60|Company 12" && found.all.rows === 24 && found.company.rows === 12 && found.company.allCompany && found.company.selected.join(",") === "false,false,true" && found.most === 24;
    console.log(JSON.stringify({ check: `decisions-tabs-${width}`, ...found, ok }));
    if (!ok) errors.push(`decisions tabs at ${width}: ${JSON.stringify(found)}`);
    await page.screenshot({ path: path.join(out, `arc-live-decisions-tabs-${width}-light.png`), fullPage: false });
    await context.close();
  }
}

{
  // A question as long as an agent can make it: it must wrap inside the card, never past it.
  const { context, page } = await open({ width: 420, height: 900, theme: "light", calm: false });
  await page.evaluate(() => {
    const { data, gw } = window.__arcLive;
    const long = "W".repeat(300);
    data.needs.items.push({ ...data.needs.items[0], id: "req-long", question: `${long} <b>bold</b>`, context: long, options: Array.from({ length: 50 }, (_, i) => `Choice ${i + 1} ${long.slice(0, 60)}`), since: Date.now() - 60_000 });
    gw.emit("arc.changed", { what: "session", sessionKey: "agent:main:ui", reason: "question" });
  });
  await sleep(1000);
  const past = await page.evaluate(() => {
    const card = document.querySelector(".nd-card").getBoundingClientRect();
    return [...document.querySelectorAll(".nd-card .ni *")].filter((el) => el.getBoundingClientRect().right > card.right + 0.5).length;
  });
  await page.screenshot({ path: path.join(out, "arc-live-long-panel.png"), fullPage: true });
  console.log(JSON.stringify({ ...(await facts(page, "arc-live-long-panel.png")), pastTheCard: past }));
  await context.close();
}

/*
 * The sample's formatted question (Frank, 26 Nov 2026: "no formatting, links dont work"), on Now at the
 * page's and the side panel's widths: its context drawn as paragraphs, a list and a link by the reader Arc ships to apps
 * (`__ui/org-chart.js`, `PlayerOneUI.questionText`), the recommended answer first with "2 more" after three, then opened,
 * then "Explain more" pressed. Without the reader in the bundle the words show as written, and the check says so.
 */
for (const [name, width] of [["page", 1440], ["panel", 420]]) {
  const { context, page } = await open({ width, height: 900, theme: "light", calm: false });
  const card = page.locator(".nd-card .ni").filter({ hasText: "Which page should the launch site build first?" }).first();
  const facts = () =>
    card.evaluate((li) => {
      const shown = [...li.querySelectorAll(".ans-area .opts button")].filter((b) => !b.hidden);
      const ctx = li.querySelector(".ctx");
      return {
        reader: !!(window.PlayerOneUI && window.PlayerOneUI.questionText),
        context: ctx ? [...ctx.children].map((el) => el.tagName.toLowerCase()) : null,
        items: ctx ? ctx.querySelectorAll("li").length : 0,
        link: ctx?.querySelector("a")?.getAttribute("href") ?? null,
        row: shown.map((b) => b.textContent),
        first: shown[0]?.getAttribute("aria-label") ?? null,
        note: li.querySelector(".q-note")?.textContent ?? null,
      };
    });
  await card.scrollIntoViewIfNeeded();
  const folded = await facts();
  await card.screenshot({ path: path.join(out, `arc-live-question-folded-${name}.png`) });
  await card.locator(".q-fold").click();
  const opened = await facts();
  await card.locator(".q-explain").click();
  await sleep(300);
  const explained = await facts();
  if (folded.link) await card.locator(".ctx a").first().click();
  await card.screenshot({ path: path.join(out, `arc-live-question-open-${name}.png`) });
  const asked = await page.evaluate(() => ({ sent: window.__arcLive.sent.map(([method]) => method), opened: window.__arcLive.opened }));
  const ok =
    folded.first === "Recommended: Home page" &&
    JSON.stringify(folded.row) === JSON.stringify(["Home page", "Pricing page", "Docs", "2 more", "Explain more"]) &&
    opened.row.length === 7 &&
    opened.row.includes("Show fewer") &&
    explained.note === "Asked to explain" &&
    !explained.row.includes("Explain more") &&
    asked.sent.includes("operator.explainRequest") &&
    !asked.sent.includes("operator.respondToRequest") &&
    // With the reader, the context is formatted and its link opens through the page; without it, plain text.
    (folded.reader
      ? JSON.stringify(folded.context) === JSON.stringify(["p", "ul", "p"]) && folded.items === 2 && folded.link === "https://example.com/launch-plan" && asked.opened.some(([kind]) => kind === "link")
      : folded.context?.length === 0);
  console.log(JSON.stringify({ check: `question-${name}`, folded, opened: opened.row, explained: explained.note, ...asked, ok }));
  if (!ok) errors.push(`the formatted question at ${width}: ${JSON.stringify({ folded, opened, explained, asked })}`);
  await context.close();
}

/** The tabs in the row beside Now, by id: each page that is built has one (`tabs.js`). */
async function tabsBesideNow() {
  const { context, page } = await open({ width: 1440, height: 900, theme: "light", calm: false });
  const ids = await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].map((tab) => tab.id.replace(/^tab-/, "")).filter((id) => id !== "now"));
  await context.close();
  return ids;
}

/** What a page beside Now drew, in one line: the tab shown, the page and the row on screen, sideways, and its errors. */
async function tabFacts(page, tab, shot, errorsBefore) {
  const found = await page.evaluate(
    ({ id, name }) => {
      const shown = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
      return {
        shot: name,
        tab: id,
        selected: document.querySelector('[role="tab"][aria-selected="true"]')?.id ?? null,
        shown: shown(document.getElementById(`panel-${id}`)),
        row: shown(document.querySelector('[role="tablist"]')),
        sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        past: (document.documentElement.scrollWidth > document.documentElement.clientWidth ? [...document.querySelectorAll("body *")] : [])
          .filter((el) => el.getBoundingClientRect().right > document.documentElement.clientWidth + 1 && el.getClientRects().length)
          .slice(0, 4)
          .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(" ").join(".")}`),
      };
    },
    { id: tab, name: shot },
  );
  found.errors = errors.length - errorsBefore;
  if (found.sideways) sideways.push(shot);
  return found;
}

const TAB_SHOTS = [
  { width: 1440, height: 900, theme: "light", full: true },
  // A pane beside the chat.
  { width: 820, height: 900, theme: "light", full: false },
  { width: 820, height: 900, theme: "dark", full: false },
  { width: 420, height: 900, theme: "light", full: false },
  { width: 390, height: 844, theme: "light", full: false },
  { width: 1440, height: 900, theme: "dark", full: true },
  { width: 420, height: 900, theme: "light", full: false, single: true },
];

// Each page beside Now, as it first draws over the sample. The sleep lets a page that draws in the next frame (the
// Organization diagram measures its lines then) settle before the shot.
for (const tab of await tabsBesideNow()) {
  for (const shot of TAB_SHOTS) {
    const errorsBefore = errors.length;
    const query = `tab=${encodeURIComponent(tab)}${shot.single ? "&single=1" : ""}`;
    const { context, page } = await open({ width: shot.width, height: shot.height, theme: shot.theme, calm: false, query });
    await sleep(900);
    const file = `arc-live-${tab}-${shot.width}-${shot.theme}${shot.single ? "-single" : ""}.png`;
    await page.screenshot({ path: path.join(out, file), fullPage: shot.full });
    console.log(JSON.stringify(await tabFacts(page, tab, file, errorsBefore)));
    if (tab === "organization") await orgDiagram(page, file, shot);
    await context.close();
  }
}

/**
 * The Organization page's diagram (A-1127-19), in one line: its nodes by name, the lines drawn between them, any node
 * past its arc's column or the window (`cut`), whether the diagram starts where the search above it does (`aligned`:
 * it takes its place in the page), and any border, margin, padding or background of its own (`frame`: Frank, 27 Nov
 * 2026, 23:11, "no border or margin of its own"). Then a press on the first division's name, which opens its detail
 * (`<base>-detail.png`) with its people and chats listed.
 */
async function orgDiagram(page, base, shot) {
  const facts = await page.evaluate(() => {
    const og = document.querySelector("#panel-organization .og");
    const bar = document.querySelector("#panel-organization .org-search");
    if (!og || og.hidden) return { nodes: [], drawn: false };
    const width = document.documentElement.clientWidth;
    const nodes = [...og.querySelectorAll("[data-org-node]")];
    const cut = nodes
      .filter((node) => {
        const r = node.getBoundingClientRect();
        const column = node.closest(".og-arcs > .og-item").getBoundingClientRect();
        return r.right > Math.min(width, column.right) + 0.5 || r.left < column.left - 0.5;
      })
      .map((node) => node.querySelector(".og-name").textContent);
    // The cards of a row are as tall as the tallest (Frank, 28 Nov 2026), in a row of the tree and in the list alike.
    const unequal = [...og.querySelectorAll(".og-kids")]
      .filter((row) => !row.hidden)
      .map((row) => [...row.children].map((item) => Math.round(item.firstChild.getBoundingClientRect().height)))
      .filter((heights) => Math.max(...heights) - Math.min(...heights) > 1);
    // A name that broke inside a word: more lines than words (a word that is cut short with an ellipsis is one line).
    const split = nodes
      .map((node) => node.querySelector(".og-name"))
      .filter((el) => {
        const lines = Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight));
        return lines > el.textContent.trim().split(/\s+/).length;
      })
      .map((el) => el.textContent);
    // A card title is clamped to two lines so a long sentence never turns a card into a tower (28 Nov 2026).
    const tall = nodes
      .map((node) => node.querySelector(".og-name"))
      .filter((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)) > 2)
      .map((el) => el.textContent);
    const style = (el) => getComputedStyle(el);
    const frame = [og, og.querySelector(".og-arcs")].flatMap((el) => {
      const s = style(el);
      const own = [];
      for (const side of ["Top", "Right", "Bottom", "Left"]) {
        if (parseFloat(s[`border${side}Width`]) > 0) own.push(`border-${side.toLowerCase()}`);
        if (parseFloat(s[`margin${side}`]) !== 0) own.push(`margin-${side.toLowerCase()}`);
        if (parseFloat(s[`padding${side}`]) !== 0) own.push(`padding-${side.toLowerCase()}`);
      }
      if (s.backgroundColor !== "rgba(0, 0, 0, 0)" && s.backgroundColor !== "transparent") own.push("background");
      if (s.boxShadow !== "none") own.push("box-shadow");
      return own.map((what) => `${el.className}:${what}`);
    });
    return {
      drawn: true,
      nodes: nodes.map((node) => node.querySelector(".og-name").textContent),
      leadless: nodes.filter((node) => node.classList.contains("og-nolead")).length,
      serves: [...og.querySelectorAll(".og-serves:not([hidden])")].map((el) => el.textContent),
      lines: og.querySelectorAll(".og-lines path").length,
      dashed: og.querySelectorAll(".og-lines path.og-serve").length,
      cut,
      unequal,
      split,
      tall,
      heights: [...og.querySelectorAll(".og-kids")].filter((row) => !row.hidden).map((row) => [...row.children].map((item) => Math.round(item.firstChild.getBoundingClientRect().height))),
      aligned: Math.round(og.getBoundingClientRect().left) === Math.round(bar.getBoundingClientRect().left),
      // The diagram takes the whole width its page gives it (Mai, 28 Nov 2026): as wide as the map's column.
      fills: Math.abs(og.getBoundingClientRect().width - document.querySelector("#panel-organization .org-map").getBoundingClientRect().width) < 1,
      width: Math.round(og.getBoundingClientRect().width),
      theme: document.documentElement.getAttribute("data-theme"),
      // A tree where it fits across, else the indented list (Frank, 28 Nov 2026: "keep the tree style").
      mode: og.dataset.mode,
      frame,
      nodeBackground: style(nodes[0]).backgroundColor,
    };
  });
  const ok = facts.drawn && facts.nodes.length > 0 && facts.lines >= facts.nodes.length - 1 && facts.cut.length === 0 && facts.unequal.length === 0 && facts.split.length === 0 && facts.tall.length === 0 && facts.aligned && facts.fills && facts.frame.length === 0;
  console.log(JSON.stringify({ shot: base, diagram: facts, ok }));
  if (!ok) errors.push(`organization diagram at ${shot.width}/${shot.theme}: ${JSON.stringify(facts)}`);
  if (shot.single) return;
  // The card's count of chats opens a division's detail (a card with none has the card itself).
  const wanted = process.env.ORG_DETAIL ? page.locator("#panel-organization .og-div", { has: page.locator(".og-name", { hasText: new RegExp(`^${process.env.ORG_DETAIL}$`) }) }) : page.locator("#panel-organization .og-div");
  const card = wanted.first();
  if (!(await card.count())) return;
  const chats = card.locator(".og-fig-press:not([hidden])");
  await ((await chats.count()) ? chats : card.locator(".og-hit")).first().click();
  await sleep(400);
  const detail = await page.evaluate(() => {
    const panel = document.querySelector("#panel-organization .org-panel");
    const og = document.querySelector("#panel-organization .og").getBoundingClientRect();
    const box = panel.getBoundingClientRect();
    // Beside the diagram, the stage's one gap away; a sheet over it (a phone, a side panel) when the page is narrow.
    const sheet = getComputedStyle(panel).position === "fixed";
    return { open: !!panel && !panel.hidden, title: panel?.querySelector("h2")?.textContent ?? "", rows: panel?.querySelectorAll(".org-rows .org-row").length ?? 0, sheet, gap: sheet ? null : Math.round(box.left - og.right), mode: document.querySelector("#panel-organization .og").dataset.mode };
  });
  await page.screenshot({ path: path.join(out, base.replace(/\.png$/, "-detail.png")), fullPage: false });
  const beside = detail.sheet || (detail.gap !== null && detail.gap >= 0 && detail.gap <= 16);
  console.log(JSON.stringify({ shot: base.replace(/\.png$/, "-detail.png"), detail, ok: detail.open && detail.rows > 0 && beside }));
  if (!detail.open || detail.rows === 0 || !beside) errors.push(`organization detail at ${shot.width}/${shot.theme}: ${JSON.stringify(detail)}`);
}

/*
 * Sending, as the person does, under the app's own sandbox (the CSP above, as the runtime sends it: no allow-forms,
 * form-action closed), at the side panel's width. A form here is blocked before its handler runs, as it was for Frank
 * on 25 Nov 2026 at 14:00, so both Sends must reach the gateway from script: the message's button, and Enter in a
 * question's box.
 */
{
  const { context, page } = await open({ width: 420, height: 900, theme: "light", calm: false });
  await page.fill(".msg-card .ans-input", "Hold the launch until the logo is picked.");
  await page.click(".msg-card .ans-other button");
  const plain = page.locator(".nd-card .ni:not(.urgent) .ans-input").first();
  await plain.fill("Friday");
  await plain.press("Enter");
  await sleep(1200);
  const facts = await page.evaluate(() => ({
    forms: document.querySelectorAll("form").length,
    sent: window.__arcLive.sent.map(([method]) => method),
    status: [...document.querySelectorAll(".msg-card .how, .nd-card .how.done")].map((n) => n.textContent),
  }));
  await page.screenshot({ path: path.join(out, "arc-live-sent-panel.png"), fullPage: false });
  const ok = facts.forms === 0 && facts.sent.includes("chat.send") && facts.sent.includes("operator.respondToRequest");
  console.log(JSON.stringify({ shot: "arc-live-sent-panel.png", ...facts, ok }));
  if (!ok) errors.push(`sending: ${JSON.stringify(facts)}`);
  await context.close();
}

// The Decisions page answers with Now's own answer box: the same check, on its own tab, under the same sandbox.
if ((await tabsBesideNow()).includes("decisions")) {
  const { context, page } = await open({ width: 420, height: 900, theme: "light", calm: false, query: "tab=decisions" });
  await sleep(600);
  const box = page.locator("#panel-decisions .ans-other").filter({ has: page.locator("button", { hasText: /^Send$/ }) }).first();
  await box.locator(".ans-input").fill("Friday");
  await box.locator(".ans-input").press("Enter");
  await sleep(1200);
  const facts = await page.evaluate(() => ({
    forms: document.querySelectorAll("form").length,
    sent: window.__arcLive.sent.map(([method]) => method),
  }));
  await page.screenshot({ path: path.join(out, "arc-live-decisions-sent-panel.png"), fullPage: false });
  const ok = facts.forms === 0 && facts.sent.includes("operator.respondToRequest");
  console.log(JSON.stringify({ shot: "arc-live-decisions-sent-panel.png", ...facts, ok }));
  if (!ok) errors.push(`sending on Decisions: ${JSON.stringify(facts)}`);
  await context.close();
}

// A crowded division (MANY=<n>): still one node on the diagram, and its detail lists every one of its chats.
if (many) {
  const { context, page } = await open({ width: 1440, height: 900, theme: "light", calm: false, query: "tab=organization" });
  await sleep(900);
  const ui = page.locator("#panel-organization .og-div .og-name", { hasText: /^UI$/ }).first();
  await ui.click();
  await sleep(600);
  const facts = await page.evaluate(() => ({
    nodes: document.querySelectorAll("#panel-organization [data-org-node]").length,
    rows: document.querySelectorAll("#panel-organization .org-panel .org-rows .org-row").length,
  }));
  await page.screenshot({ path: path.join(out, "arc-live-organization-crowded.png"), fullPage: false });
  const ok = facts.rows > many;
  console.log(JSON.stringify({ shot: "arc-live-organization-crowded.png", ...facts, ok }));
  if (!ok) errors.push(`a crowded division's detail: ${JSON.stringify(facts)}`);
  await context.close();
}

// Switching tabs moves nothing sideways (Frank, 25 Nov 2026 15:09): not the content, when one page scrolls and the next
// does not, and not the other tabs, when the chosen one turns bold. Each tab is chosen in turn at page and side-panel
// width; the content's left edge and width, and every tab's place, must stay the same throughout.
for (const width of [1440, 420]) {
  const { context, page } = await open({ width, height: 900, theme: "light", calm: false });
  const ids = await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].map((tab) => tab.id));
  const seen = [];
  for (const id of [...ids, ids[0]]) {
    await page.click(`#${id}`);
    await sleep(300);
    seen.push(
      await page.evaluate((chosen) => {
        const main = document.querySelector("main").getBoundingClientRect();
        return {
          tab: chosen,
          scrolls: document.documentElement.scrollHeight > document.documentElement.clientHeight,
          // What the eye sees move: the content's left edge and width. The root's clientWidth is not one of them: with
          // the gutter kept, a page with no scrollbar reports the gutter as client room while drawing nothing in it.
          content: [Math.round(main.left), Math.round(main.width)],
          gutter: getComputedStyle(document.documentElement).scrollbarGutter,
          row: Math.round(document.querySelector('[role="tablist"]').getBoundingClientRect().width),
          // Each tab's place in the row: the row scrolls itself to show the chosen tab on a narrow page, which is no move.
          tabs: [...document.querySelectorAll('[role="tab"]')].map((tab) => [tab.offsetLeft, Math.round(tab.getBoundingClientRect().width * 10) / 10]),
        };
      }, id),
    );
  }
  const first = JSON.stringify([seen[0].content, seen[0].row, seen[0].tabs]);
  const moved = seen.filter((s) => JSON.stringify([s.content, s.row, s.tabs]) !== first).map((s) => s.tab);
  const ok = moved.length === 0;
  // What moved, and by what: the content's edges and the row's width on each tab, and every tab's place in the row.
  const by = moved.length ? seen.map((s) => [s.tab.replace(/^tab-/, ""), ...s.content, s.row, s.tabs.map((t) => t.join("/")).join(" ")]) : [];
  console.log(JSON.stringify({ check: `tabs-${width}`, gutter: seen[0].gutter, scrolling: seen.filter((s) => s.scrolls).map((s) => s.tab), still: seen.filter((s) => !s.scrolls).map((s) => s.tab), moved, ok, by }));
  if (!ok) errors.push(`switching tabs at ${width}: ${JSON.stringify(seen)}`);
  await context.close();
}

{
  // Filed tasks left at "active" by an office that closed (the Arc lead, 26 Nov 2026: Live arc counted 96 of them as
  // running). A filed status puts a task in Open, never Running: only the journal's latest entry does (Frank, 26 Nov
  // 09:37: "Active = open but idle"). Six files at active or in progress, one of them with a journal entry at work, and
  // one at work by the journal in a chat that has left the tree, which is open too (A-1126-18, step 1).
  const titles = ["Org view, the map", "Voice routing resolver", "Trim the config schema", "Locks for agents", "Fast voice tools", "Write the launch notes"];
  const init = (titles) => {
    const { gw } = window.__arcLive;
    const read = gw.request;
    const root = "agent:main:main";
    const filed = titles.map((title, i) => ({ id: `T-${(0x7a000000 + i).toString(16)}aa`, kind: "task", title, status: i % 2 ? "in progress" : "active", owner: null, division: "", date: `2026-11-2${i}`, summary: "", file: `tasks/${i}.md`, url: "", replaces: [], replacedBy: [] }));
    const worked = { id: 90001, at: Date.now() - 3 * 60000, who: "Arc lead", sessionKey: root, rootKey: root, arc: root, kind: "status", scale: "task", urgency: "routine", status: "active", taskId: filed[5].id, note: "Writing the launch notes.", divisions: [], runtime: false };
    // At work by the journal, but its chat is no longer in the tree: open, nobody at it.
    const left = { ...worked, id: 90002, at: Date.now() - 5 * 60000, who: "Voice worker", sessionKey: "agent:voice:ended-1", taskId: filed[4].id, note: "Wiring the voice tools." };
    gw.request = (method, params) => {
      if (method === "arc.records.list") return window.__feed(params.kind === "task" ? filed : [], params);
      if (method === "journal.query" && params.taskId === filed[5].id) return Promise.resolve({ ok: true, payload: { ok: true, entries: [worked], nextCursor: null } });
      if (method === "journal.query" && params.taskId === filed[4].id) return Promise.resolve({ ok: true, payload: { ok: true, entries: [left], nextCursor: null } });
      if (method === "journal.query" && !params.taskId) return Promise.resolve(read(method, params)).then((answer) => (answer && answer.ok && answer.payload && Array.isArray(answer.payload.entries) ? { ...answer, payload: { ...answer.payload, entries: [worked, left, ...answer.payload.entries] } } : answer));
      return read(method, params);
    };
  };
  const { context, page } = await open({ width: 1440, height: 900, theme: "light", calm: false, init: { fn: init, arg: titles } });
  const found = await page.evaluate(async (titles) => {
    document.getElementById("tab-tasks").click();
    const has = (t) => [...document.querySelectorAll("#panel-tasks .rc-title")].some((el) => el.textContent === t);
    const t0 = performance.now();
    while (!has(titles[0]) && performance.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 800));
    const sectionOf = (t) => [...document.querySelectorAll("#panel-tasks .rc-sec")].find((sec) => [...sec.querySelectorAll(".rc-title")].some((el) => el.textContent === t))?.dataset.section ?? null;
    const count = document.querySelector("#tab-tasks .count");
    return { sections: Object.fromEntries(titles.map((t) => [t, sectionOf(t)])), tabNumber: count && !count.hidden ? count.textContent : null, tabTitle: count?.title || null, tabName: document.getElementById("tab-tasks").getAttribute("aria-label") };
  }, titles);
  // EXPECT_TASKS=0 records the facts of an older copy (APP_DIR) without failing the run.
  const onlyJournalRuns = Object.entries(found.sections).every(([t, sec]) => (t === "Write the launch notes" ? sec === "running" : sec === "open"));
  console.log(JSON.stringify({ check: "tasks-filed-active", ...found, ok: onlyJournalRuns }));
  if (!onlyJournalRuns && process.env.EXPECT_TASKS !== "0") errors.push(`filed tasks at active: ${JSON.stringify(found)}`);
  await page.screenshot({ path: path.join(out, "arc-live-tasks-filed-light.png"), fullPage: true });
  await context.close();
}

{
  // Tasks with thousands filed (A-1126-23): mai files 774 and growing, 548 open. The page reads Open 24 at a time and
  // Done not at all while folded, counts both from the feed, and paints in under a second.
  const { context, page } = await open({ width: 1440, height: 900, theme: "light", calm: false });
  const found = await page.evaluate(async () => {
    const { gw } = window.__arcLive;
    const read = gw.request;
    const day = (i) => new Date(Date.UTC(2026, 10, 25) - Math.floor(i / 5) * 86400000).toISOString().slice(0, 10);
    const filed = Array.from({ length: 3000 }, (_, i) => ({ id: `T-${(0x30000000 + i).toString(16)}`, kind: "task", title: `Filed task ${i + 1}`, status: i % 3 ? "open" : "done", owner: null, division: "ui-0f868447db37", date: day(i), summary: "", file: `ui/tasks/${i}.md`, url: "", replaces: [], replacedBy: [] }));
    const reads = [];
    gw.request = (method, params) => {
      if (method !== "arc.records.list") return read(method, params);
      reads.push(params);
      return window.__feed(params.kind === "task" ? filed : [], params);
    };
    const t0 = performance.now();
    document.getElementById("tab-tasks").click();
    const rows = () => document.querySelectorAll('#panel-tasks .rc-sec[data-section="open"] .rc');
    while (!rows().length && performance.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const ms = Math.round(performance.now() - t0);
    await new Promise((r) => setTimeout(r, 800));
    const count = (id) => document.querySelector(`#panel-tasks .rc-sec[data-section="${id}"] .rc-n`)?.textContent ?? null;
    const more = document.querySelector('#panel-tasks .rc-sec[data-section="open"] .tk-more');
    const most = Math.max(0, ...reads.filter((p) => Array.isArray(p.section) && (p.section.includes("open") || p.section.includes("done"))).map((p) => p.limit));
    return { ms, rows: rows().length, open: count("open"), done: count("done"), more: more && !more.hidden ? more.textContent : null, most, doneRead: reads.some((p) => Array.isArray(p.section) && p.section.includes("done")) };
  });
  // EXPECT_TASKS=0 records an older copy's facts without failing the run.
  // Done is the 1000 filed and any the sample's journal finished; Open the 2000 filed, the journal naming none of them.
  const ok = found.ms < 1000 && found.rows > 0 && found.rows <= 24 && found.open === "2000" && Number(found.done) >= 1000 && found.more === "1976 more" && found.most === 24 && !found.doneRead;
  console.log(JSON.stringify({ check: "tasks-many", ...found, ok }));
  if (!ok && process.env.EXPECT_TASKS !== "0") errors.push(`tasks with thousands filed: ${JSON.stringify(found)}`);
  await page.screenshot({ path: path.join(out, "arc-live-tasks-many-light.png"), fullPage: false });
  await context.close();
}

// A row that opens in place grows from nothing and shrinks to nothing, with no jump at either end (Frank, 25 Nov 2026
// 15:10): on each page, the first row's detail is measured right after the press that opens it (before any frame: 0)
// and on every frame of its close until it is hidden (its last height: 0). A padding left out of the motion shows here.
for (const tab of ["now", "activity", "chats", "tasks", "decisions"]) {
  const { context, page } = await open({ width: 1440, height: 900, theme: "light", calm: false, query: tab === "now" ? "" : `tab=${tab}` });
  await sleep(600);
  const facts = await page.evaluate(async (id) => {
    const panel = document.getElementById(`panel-${id}`) || document;
    const toggle = [...panel.querySelectorAll('[aria-expanded="false"][aria-controls]')].find((b) => !b.closest('[role="tablist"]') && b.getClientRects().length);
    if (!toggle) return { tab: id, row: false };
    const part = () => document.getElementById(toggle.getAttribute("aria-controls"));
    const height = () => (part() && !part().hidden ? part().getBoundingClientRect().height : null);
    const frames = (ms) =>
      new Promise((resolve) => {
        const seen = [];
        const t0 = performance.now();
        const step = () => {
          seen.push(height());
          if (performance.now() - t0 < ms) requestAnimationFrame(step);
          else resolve(seen);
        };
        requestAnimationFrame(step);
      });
    toggle.click();
    const first = height();
    const opening = await frames(400);
    toggle.click();
    const closing = await frames(400);
    const shown = closing.filter((h) => h !== null);
    return { tab: id, row: true, first: Math.round(first * 10) / 10, full: Math.round(Math.max(...opening.filter((h) => h !== null)) * 10) / 10, last: shown.length ? Math.round(Math.min(...shown) * 10) / 10 : 0, hiddenAtEnd: closing[closing.length - 1] === null };
  }, tab);
  // Under load a frame near the end can be missed, so the last height seen may be a step short of 0: allow 2.5% of the
  // open height (about 6 px at 230), still well under the 12 to 16 px of padding the jump left behind before #313.
  const slack = Math.max(1, (facts.full || 0) * 0.025);
  const ok = !facts.row || (facts.first <= slack && facts.last <= slack && facts.hiddenAtEnd);
  console.log(JSON.stringify({ check: `expand-${tab}`, ...facts, ok }));
  if (!ok) errors.push(`opening a row on ${tab}: ${JSON.stringify(facts)}`);
  await context.close();
}

// Nothing a refresh does takes a box from the person typing in it (Frank, 26 Nov 2026 09:31: "make sure nothing (even a
// live arc page refreshing) can take the input away from text boxes i'm writing in"; 09:32: no "unsaved draft"
// warning, just never interrupt). In every box and choice on every page: type, select part of it, let a read land that
// changes the arc (a new question, a new task's entry, a new running chat), then type again. The box must still have
// focus, its caret where the person left it, and its words, so the second keystroke replaces the selection
// ("hello world" with "llo w" selected, then "X": "heXorld"). Now's two boxes are also typed in across a resize that
// moves Now's parts between one column and two. On the dev-card sample, which has a question for every answer box.
if (!process.env.SAMPLE) {
  const BOXES = [
    ["now", "write", ".a-message .ans-input"],
    ["now", "answer", ".a-needs .ni .ans-input"],
    ["decisions", "answer", "#panel-decisions .rc-wait .ni .ans-input"],
    ["tasks", "search", "#panel-tasks .rc-search"],
    ["chats", "search", '#panel-chats input[type="search"]'],
    ["activity", "search", "#panel-activity .act-search"],
    ["organization", "search", "#panel-organization .org-search"],
  ];
  const CHOICES = [
    ["tasks", "division", "#panel-tasks select"],
    ["chats", "division", "#panel-chats .ch-select"],
    ["activity", "filter", "#panel-activity .act-sel"],
  ];
  /** A read that changes the arc on every page: a new question, a new task's entry and a new running chat. */
  const refresh = () => {
    const { data, gw } = window.__arcLive;
    const n = (window.__probeN = (window.__probeN || 0) + 1);
    const now = Date.now();
    if (data.needs.items.length) data.needs.items.unshift({ ...data.needs.items[0], id: `req-probe-${n}`, question: `Probe question ${n}?`, since: now });
    if (data.entries.length) data.entries.unshift({ ...data.entries[0], id: 90000 + n, at: now, kind: "status", status: "active", note: `Probe work ${n}`, taskId: `probe-${n}`, runtime: false });
    const worker = data.tree.sessions.find((s) => s.role === "worker") || data.tree.sessions[data.tree.sessions.length - 1];
    data.tree.sessions.push({ ...worker, key: `agent:main:probe-${n}`, title: `Probe chat ${n}`, label: null, state: "running", lastActiveAt: new Date(now).toISOString(), leads: [] });
    gw.emit("arc.changed", { what: "session", sessionKey: worker.key, reason: "question" });
    gw.emit("arc.changed", { what: "journal", rootKey: "agent:main:main", sessionKey: worker.key, divisionIds: [], entry: {}, ts: now });
  };
  const state = () => {
    const el = window.__probeEl;
    return { focused: document.activeElement === el, connected: el.isConnected, value: el.value, sel: el.selectionStart === undefined ? null : [el.selectionStart, el.selectionEnd] };
  };
  for (const width of [1440, 420]) {
    const { context, page } = await open({ width, height: 900, theme: "light", calm: false });
    const results = [];
    /** Types in the box, selects "llo w", lets `between` happen, types "X": what the box holds at each step. */
    const typeAcross = async (tab, sel, between) => {
      await page.click(`#tab-${tab}`);
      await sleep(400);
      if (tab === "activity") {
        const sw = page.locator("#act-show-everything");
        if ((await sw.count()) && (await sw.getAttribute("aria-checked")) !== "true") {
          await sw.click();
          await sleep(400);
        }
      }
      const box = page.locator(sel).first();
      if (!(await box.count())) return { missing: true };
      await box.click();
      await page.keyboard.type("hello world");
      await page.evaluate((s) => {
        window.__probeEl = document.querySelector(s);
        window.__probeEl.setSelectionRange(2, 7);
      }, sel);
      await between();
      const after = await page.evaluate(state);
      await page.keyboard.type("X");
      const typed = await page.evaluate(state);
      const ok = after.focused && after.connected && after.value === "hello world" && JSON.stringify(after.sel) === "[2,7]" && typed.value === "heXorld";
      // Leave the box empty and unfocused for the next, so a held list takes what it held.
      await page.evaluate(() => {
        const el = window.__probeEl;
        el.value = "";
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.blur();
      });
      await sleep(600);
      return { after, typed: typed.value, ok };
    };
    for (const [tab, name, sel] of BOXES) {
      const fact = await typeAcross(tab, sel, async () => {
        await page.evaluate(refresh);
        await sleep(1500);
      });
      results.push({ box: `${tab}/${name}`, during: "read", ...fact, ok: !!fact.ok });
    }
    if (width === 1440) {
      for (const [, name, sel] of BOXES.filter(([tab]) => tab === "now")) {
        const fact = await typeAcross("now", sel, async () => {
          await page.setViewportSize({ width: 820, height: 900 });
          await sleep(500);
          await page.setViewportSize({ width: 1440, height: 900 });
          await sleep(500);
        });
        results.push({ box: `now/${name}`, during: "resize", ...fact, ok: !!fact.ok });
      }
    }
    for (const [tab, name, sel] of CHOICES) {
      await page.click(`#tab-${tab}`);
      await sleep(400);
      if (tab === "activity") {
        const sw = page.locator("#act-show-everything");
        if ((await sw.count()) && (await sw.getAttribute("aria-checked")) !== "true") {
          await sw.click();
          await sleep(400);
        }
      }
      const choice = page.locator(sel).first();
      if (!(await choice.count())) {
        results.push({ box: `${tab}/${name}`, missing: true, ok: false });
        continue;
      }
      await choice.focus();
      const before = await page.evaluate((s) => {
        window.__probeEl = document.querySelector(s);
        return window.__probeEl.value;
      }, sel);
      await page.evaluate(refresh);
      await sleep(1500);
      const after = await page.evaluate(() => ({ focused: document.activeElement === window.__probeEl, connected: window.__probeEl.isConnected, value: window.__probeEl.value }));
      results.push({ box: `${tab}/${name}`, during: "read", before, ...after, ok: after.focused && after.connected && after.value === before });
      await page.evaluate(() => window.__probeEl.blur());
    }
    // A row that moves keeps the focus in it: a keyed list in the page's own code, its rows each with a box and a
    // button, reordered while one is focused (the box with its caret, then the button).
    for (const kind of ["box", "button"]) {
      const fact = await page.evaluate(async (what) => {
        const dom = window.ArcLiveDom;
        const list = document.createElement("ul");
        document.querySelector("main").appendChild(list);
        const draw = dom.keyedList(list, {
          key: (item) => item,
          make: (item) => dom.h("li", null, dom.h("input", { type: "text", value: `row ${item}` }), dom.h("button", { type: "button" }, item)),
        });
        draw(["a", "b", "c"]);
        const target = list.children[2].querySelector(what === "box" ? "input" : "button");
        target.focus();
        if (what === "box") target.setSelectionRange(1, 3);
        draw(["c", "a", "b"]);
        await new Promise((resolve) => setTimeout(resolve, 300));
        const out = { focused: document.activeElement === target, moved: list.children[0].contains(target), sel: what === "box" ? [target.selectionStart, target.selectionEnd] : null };
        list.remove();
        return out;
      }, kind);
      results.push({ box: `list/${kind}`, during: "reorder", ...fact, ok: fact.focused && fact.moved && (kind !== "box" || JSON.stringify(fact.sel) === "[1,3]") });
    }
    const failed = results.filter((r) => !r.ok);
    console.log(JSON.stringify({ check: `typing-holds-${width}`, held: results.filter((r) => r.ok).map((r) => `${r.box}@${r.during}`), failed, ok: failed.length === 0 }));
    if (failed.length) errors.push(`typing at ${width}: ${JSON.stringify(failed)}`);
    await context.close();
  }
}

await browser.close();
console.log(errors.length ? `ERRORS (${errors.length}):\n${errors.join("\n")}` : "no console errors");
console.log(sideways.length ? `SIDEWAYS: ${sideways.join(", ")}` : "nothing scrolls sideways");
console.log(badLayouts.length ? `NOW LAYOUT: holes or cut parts in ${badLayouts.join(", ")}` : "Now: no holes, nothing cut");
if (errors.length || sideways.length || badLayouts.length) process.exitCode = 1;
