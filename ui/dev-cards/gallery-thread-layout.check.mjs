/**
 * A real-browser check of the thread layout (gallery-thread-layout.tsx), as an operator would see it, for show, compact
 * and hide, on a page (1280 wide, avatars in the gutter), a phone (390 wide) and the narrow chat beside the tabs (480
 * wide, `squeezed`), light theme. Run vite from `ui/` on a free port first
 * (`VITE_NO_HTTPS=1 npx vite --port 3441 --strictPort`), then, from `ui/`:
 *
 *   node dev-cards/gallery-thread-layout.check.mjs http://127.0.0.1:3441 <out dir> <label>
 *
 * The threads: `steps` (a turn whose replies only load tools between the messages, then the answer), `solo` (nobody
 * but the operator and the agent), `frank` (shaped like Frank's screenshot of 25 Nov 09:55), `running` and `starting`
 * (a run above a reply still being produced, with words and without).
 *
 * Per case it checks that the words are on screen and nothing is doubled; in compact and hide, that each reply with
 * words has its own footer and only the replies with nothing to read fold (Frank, 25 Nov 09:55); that each run of
 * messages between agents is one chip on the footer row just above it, a reply's or the operator's, never a reply's
 * still running (Frank, 25 Nov 10:06); and, for every chip, its placement, its size, that it adds no height and that its
 * centre is within 1 px of the centre of the footer's time text beside it. Opened, a chip's messages come just below it.
 * Show draws every card as it always did. It writes a screenshot per case and `<label>-check.json`, prints a summary,
 * and exits 1 on any failure. `EXPECT=0` records the facts and the shots with no expectations (a "before" run on main).
 * The gallery stands in for a live gateway. The browser is Playwright's own Chromium.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3441";
const out = path.resolve(process.argv[3] ?? "thread-layout-check");
const label = process.argv[4] ?? "check";
const expecting = process.env.EXPECT !== "0";
mkdirSync(out, { recursive: true });

const VIEWS = {
  page: { viewport: { width: 1280, height: 900 } },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  beside: { viewport: { width: 1280, height: 900 }, squeezed: true },
};
/** Tall enough for the whole thread to be on screen, so every row can be measured and is in the shot. */
const HEIGHT = {
  frank: { page: 2100, phone: 3000, beside: 2400 },
  steps: { page: 1100, phone: 1300, beside: 1200 },
  "silent-stack": { page: 1200, phone: 1600, beside: 1400 },
  "compact-names": { page: 960, phone: 1200, beside: 1100 },
};
const contextOf = (view, thread, mode) => {
  const { squeezed: _squeezed, ...options } = VIEWS[view];
  const tall = HEIGHT[thread]?.[view];
  const height = tall ? (mode === "show" ? Math.round(tall * 1.4) : tall) : options.viewport.height;
  return { ...options, viewport: { width: options.viewport.width, height } };
};
const AVATAR = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="#d9d4cc"/></svg>';
// The runner has no Inter and no network, and its `sans-serif` is a monospace face: the chrome falls back to these.
const SANS = '* { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; } .font-mono, .font-mono * { font-family: "DejaVu Sans Mono", "Liberation Mono", monospace !important; }';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const WORDS = {
  steps: ["Ask the reviewer to check the branch", "Reviewer approved with two nits"],
  solo: ["Ask the reviewer to check the branch", "Nobody else is in this chat"],
  frank: ["Check the runner queue", "Asking the reviewer which runner is free", "One clean test is running on afl", "The test passed: 412 tests", "Great.", "Merge it and tell the reviewer", "Merged, and the reviewer knows", "Thanks."],
  running: ["Run the full checks on the branch", "Starting the checks", "The checks are running on afl"],
  guided: ["Did you send the UI changes yet?"],
  starting: ["Run the full checks on the branch", "Starting the checks"],
  "silent-stack": [
    "Keep checking the repo search and build seats",
    "Reminder: check the release notes at 17:00",
    "Repo search is back and the runner is free",
  ],
  "compact-names": [
    "Are we ready for tonight's 01:00 roll?",
    "Footer spacing and mobile checks are all green.",
    "Checked with Lumi",
    "Sounds good — go ahead with the 01:00 roll.",
    "Send me a quick summary once it's live.",
    "Will do. I'll kick off the roll at 01:00",
  ],
};
const CARDS = {
  steps: ["Please review branch X", "Looks good, two nits.", "Thanks, merging after nits."],
  frank: ["Which runner is free for a ten minute test?", "afl is free until 11:00.", "Test passed on afl: 412 tests, no failures.", "Merging the branch now; afl is free again.", "Deploy is green."],
  running: ["Can I take afl for twenty minutes?", "Yes, afl is yours until 11:20."],
  starting: ["Can I take afl for twenty minutes?", "Yes, afl is yours until 11:20."],
  solo: [],
  guided: ["The footer fix is merged and goes in the next roll."],
  "silent-stack": ["Worker update ss-c1-1", "Worker update ss-c6-2"],
  "compact-names": ["Footer spacing and mobile checks are all green on the build."],
};
/**
 * In compact and hide: the footers each thread draws (replies' footer slots, rows of replies with nothing to read, the
 * operator's footer rows) and the chips, each by the start of the words of the row it stands on and its count.
 */
const LAYOUT = {
  steps: { replyFooters: 1, bareRows: 0, operatorFooters: 1, chips: [["Ask the reviewer", "3"]] },
  solo: { replyFooters: 1, bareRows: 0, operatorFooters: 1, chips: [] },
  frank: {
    replyFooters: 5,
    bareRows: 1,
    operatorFooters: 3,
    chips: [["Asking the reviewer which runner", "2"], ["One clean test is running", "1"], ["Merge it and tell", "1"], ["", "1"]],
  },
  running: { replyFooters: 2, bareRows: 0, operatorFooters: 1, chips: [["Starting the checks", "2"]] },
  // Frank's 11:28 case: one footer row for the two empty replies, carrying the chip right above the folded message.
  guided: { replyFooters: 1, bareRows: 1, operatorFooters: 1, chips: [["", "1"]] },
  starting: { replyFooters: 2, bareRows: 0, operatorFooters: 1, chips: [["Starting the checks", "2"]] },
  // Frank's 14 Dec 16:59 case: 8 silent turns + 2 agent timers collapse to 1 bare row with chip 21, plus 1 reply with words.
  "silent-stack": { replyFooters: 2, bareRows: 1, operatorFooters: 1, chips: [["", "21"]] },
  "compact-names": { replyFooters: 3, bareRows: 0, operatorFooters: 2, chips: [["Are we ready for tonight's 01:00 roll?", "1"]] },
};

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const result = { label, base, expecting, at: new Date().toISOString(), cases: {}, failures: [], ok: true };

async function check(thread, mode, view, open, theme = "light") {
  const key = `${thread}-${mode}-${theme}-${view}${open ? "-open" : ""}`;
  const errors = [];
  const context = await browser.newContext({ ...contextOf(view, thread, mode), colorScheme: theme });
  await context.route("**/__avatars__/**", (route) => route.fulfill({ status: 200, contentType: "image/svg+xml", body: AVATAR }));
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.fulfill({ status: 200, contentType: "text/css", body: "" }));
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`pageerror: ${String(error).slice(0, 300)}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text().slice(0, 300)}`);
  });
  page.on("requestfailed", (request) => errors.push(`requestfailed: ${request.url().slice(0, 200)}`));
  const query = new URLSearchParams({ mode, theme, thread, ...(VIEWS[view].squeezed ? { squeezed: "1" } : {}) });
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(`${base}/dev-cards/gallery-thread-layout.html?${query}`, { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  await page.addStyleTag({ content: SANS });
  const words = WORDS[thread];
  await page.waitForFunction((text) => document.body.innerText.includes(text), words[words.length - 1], { timeout: 60_000 });
  await sleep(900);
  let opened = null;
  if (open) {
    // The chip on the operator's merged bubbles in `frank`, else the first.
    const chips = page.locator("[data-team-chat-chip]");
    const target = thread === "frank" && (await chips.count()) >= 3 ? chips.nth(2) : page.locator("[data-team-chat-run]").first();
    await target.click();
    await sleep(700);
    opened = await target.evaluate((chip) => {
      const r = chip.getBoundingClientRect();
      return { bottom: r.bottom };
    });
  }
  const facts = await page.evaluate(() => {
    const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
    const box = (r) => ({ x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 });
    /** The time's own text in a footer row ("just now", "4 min ago", "10:02"), measured as the glyphs' box. */
    const timeRect = (footer) => {
      const walker = document.createTreeWalker(footer, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!/just now|ago|^\s*\d{1,2}:\d{2}/.test(node.textContent ?? "")) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const r = range.getBoundingClientRect();
        if (r.height > 0) return r;
      }
      return null;
    };
    const textOf = (el) => (el?.innerText ?? "").replace(/\s+/g, " ").trim();
    const footerOf = (chip) => chip.closest("[data-operator-footer]") ?? chip.closest("[data-progress-slot]");
    const chips = [...document.querySelectorAll("[data-team-chat-chip]")].map((chip) => {
      const footer = footerOf(chip);
      const operator = footer?.hasAttribute("data-operator-footer") ?? false;
      // The row the chip stands on: the bubble or reply the footer closes.
      const host = footer?.parentElement ?? null;
      const time = footer ? timeRect(footer) : null;
      const c = chip.getBoundingClientRect();
      const f = footer?.getBoundingClientRect();
      // It is out of the flow: the row is as tall with it as without it.
      let heights = null;
      const slot = chip.closest("[data-team-chat-chip-slot]") ?? chip;
      if (host) {
        const withChip = host.getBoundingClientRect().height;
        const display = slot.style.display;
        slot.style.display = "none";
        const without = host.getBoundingClientRect().height;
        slot.style.display = display;
        heights = { withChip, without };
      }
      return {
        placement: chip.getAttribute("data-team-chat-chip"),
        count: textOf(chip),
        footer: operator ? "operator" : footer?.closest("[data-reply-steps-only]") ? "bare" : "reply",
        // The words of the row it stands on (none for a row of replies with nothing to read), its footer left out.
        host: textOf(host).replace(textOf(footer), "").trim().slice(0, 60),
        inRunningReply: Boolean(chip.closest("[data-reply-starting]")) || Boolean(footer?.querySelector(".animate-spin")),
        chip: box(c),
        footerBox: f ? box(f) : null,
        time: time ? box(time) : null,
        centreDelta: time ? Math.round((c.y + c.height / 2 - (time.y + time.height / 2)) * 100) / 100 : null,
        heights,
        visible: visible(chip),
      };
    });
    const isInsideTeamCard = (el) => Boolean(el.closest(".group")?.querySelector("[data-team-chat-body]"));
    const names = [...document.querySelectorAll("button[title$=\"'s page\"], .text-xs.font-semibold")]
      .filter((el) => visible(el) && !isInsideTeamCard(el))
      .map((el) => (el.textContent ?? "").trim())
      .filter(Boolean);
    const replyAgentNames = [...document.querySelectorAll("button[title$=\"'s page\"]")]
      .filter((el) => visible(el) && !isInsideTeamCard(el))
      .map((el) => (el.textContent ?? "").trim())
      .filter(Boolean);
    return {
      text: document.body.innerText,
      replyFooters: document.querySelectorAll("[data-progress-slot]").length,
      bareRows: document.querySelectorAll("[data-reply-steps-only]").length,
      operatorFooters: document.querySelectorAll("[data-operator-footer]").length,
      lines: document.querySelectorAll("[data-team-chat-run]:not([data-team-chat-chip])").length,
      noticeStrips: [...document.querySelectorAll("[data-notice]")].filter(visible).map(textOf),
      chips,
      names: [...new Set(names)],
      replyAgentNames: [...new Set(replyAgentNames)],
      agentNameShown: replyAgentNames.includes("Mai"),
      scrollWidth: document.documentElement.scrollWidth,
      // Where each card's words stand, for "opened, the messages come just below the chip".
      cardTops: Object.fromEntries(
        [...document.querySelectorAll("p, span, div")]
          .filter((el) => el.childElementCount === 0 && visible(el))
          .map((el) => [textOf(el), el.getBoundingClientRect().top]),
      ),
    };
  });

  const checks = [];
  const expect = (name, ok) => checks.push({ name, ok: Boolean(ok) });
  const folding = mode !== "show";
  for (const said of words) expect(`the words "${said}" are on screen`, facts.text.includes(said));
  expect("no console error, page error or failed request", errors.length === 0);
  expect("the page does not scroll sideways", facts.scrollWidth <= contextOf(view, thread, mode).viewport.width);
  if (thread === "silent-stack") {
    expect("agent timer notice 'Coder check' draws no notice card in the thread", !facts.noticeStrips.some((s) => s.includes("Coder check")));
    expect("person-set timer notice still draws a notice card", facts.noticeStrips.some((s) => s.includes("Reminder: check the release notes at 17:00")));
  }
  if (!folding) {
    for (const card of CARDS[thread]) expect(`the card "${card}" is on screen`, facts.text.includes(card));
    expect("no chip and no line in show", facts.chips.length + facts.lines === 0);
    if (thread === "silent-stack") {
      // In show mode, s6, s7, and s8 have no visible team card between them and collapse into one bare row across the
      // agent timer and session-end entries (6 bare rows instead of 8).
      expect("show mode collapses adjacent silent turns with no visible card between them", facts.bareRows === 6);
    }
  } else {
    const want = LAYOUT[thread];
    if (!open) for (const card of CARDS[thread]) expect(`the card "${card}" is folded`, !facts.text.includes(card));
    expect(`${want.replyFooters} reply footers (each reply with words its own)`, facts.replyFooters === want.replyFooters);
    expect(`${want.bareRows} rows of replies with nothing to read`, facts.bareRows === want.bareRows);
    expect(`${want.operatorFooters} operator footer rows (merged bubbles share one)`, facts.operatorFooters === want.operatorFooters);
    expect("no line in the flow: every run has a footer row above it", facts.lines === 0);
    expect(`${want.chips.length} chips, one per run`, facts.chips.length === want.chips.length);
    want.chips.forEach(([host, count], index) => {
      const chip = facts.chips[index];
      expect(`chip ${index + 1} (${count}) stands on "${host || "the row of replies with nothing to read"}"`, chip && chip.count === count && (host ? chip.host.includes(host) : chip.footer === "bare"));
    });
    facts.chips.forEach((chip, index) => {
      const n = `chip ${index + 1}`;
      const gutter = view === "page";
      const placement = gutter ? "gutter" : chip.footer === "operator" ? "edge" : "inline";
      expect(`${n} is placed ${placement}`, chip.placement === placement);
      expect(`${n} is never on a reply still running`, !chip.inRunningReply);
      expect(`${n} is 28 px tall`, Math.abs(chip.chip.h - 28) <= 1);
      expect(`${n}'s centre is within 1 px of its footer's time text (${chip.centreDelta})`, chip.centreDelta !== null && Math.abs(chip.centreDelta) <= 1);
      expect(`${n} adds no height`, chip.heights && Math.abs(chip.heights.withChip - chip.heights.without) < 0.5);
      if (gutter) expect(`${n} is in the gutter, left of the column`, chip.footerBox && chip.chip.x + chip.chip.w <= chip.footerBox.x + 2);
      else expect(`${n} leads its row at the column's left edge`, chip.footerBox && Math.abs(chip.chip.x - chip.footerBox.x) <= 8);
      if (chip.time) expect(`${n} does not touch the time`, chip.chip.x + chip.chip.w <= chip.time.x || chip.chip.x >= chip.time.x + chip.time.w);
    });
    if (open && opened) {
      const revealed = thread === "frank" ? "Merging the branch now; afl is free again." : CARDS[thread][0];
      const top = facts.cardTops[revealed];
      expect(`opened, "${revealed}" is on screen`, facts.text.includes(revealed));
      expect(`opened, "${revealed}" comes just below the chip`, top !== undefined && top >= opened.bottom - 2 && top - opened.bottom < 160);
    }
  }
  // D-f4ec315b9104: in compact and hide, the operator's name ("Sam") and the chat's own agent's name ("Mai") are never
  // shown over their own messages, whoever else takes part; only other agents' names (e.g. "Lumi") show on their own
  // messages. Show mode is unchanged (beside the tabs, the operator's own name is always left out: operator, 2026-10-13).
  const namesLeftOut = folding;
  const operatorShown = !namesLeftOut && view !== "beside";
  expect(operatorShown ? "the operator's name shows" : "the operator's name is left out", facts.names.includes("Sam") === operatorShown);
  // The chat's own agent's name stands over a reply with words: `guided` has only empty replies, so it never shows one.
  if (thread !== "guided") {
    expect(namesLeftOut ? "the chat's own agent's name is left out" : "the chat's own agent's name shows", facts.agentNameShown === !namesLeftOut);
  }
  if (thread === "compact-names") {
    expect("other agent's name (Lumi) shows on her own message", facts.replyAgentNames.includes("Lumi"));
  }
  await page.screenshot({ path: path.join(out, `${label}-${key}.png`) });
  const { text: _text, cardTops: _tops, ...rest } = facts;
  result.cases[key] = { ...rest, errors, checks };
  if (expecting) for (const item of checks) if (!item.ok) result.failures.push(`${key}: ${item.name}`);
  await context.close();
}

/**
 * D-bfd604cdaa2b ("the screen never moves under input"): focus the chat composer, type into it, then deliver a live
 * incoming teammate message while focused. The composer box must not shift, focus/value/selection must hold, existing
 * own-message rows above must not shift, and own names must stay hidden.
 */
async function checkInputStability(theme, view) {
  const key = `input-stability-compact-${theme}-${view}`;
  const errors = [];
  const context = await browser.newContext({ ...VIEWS[view], colorScheme: theme });
  await context.route("**/__avatars__/**", (route) => route.fulfill({ status: 200, contentType: "image/svg+xml", body: AVATAR }));
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.fulfill({ status: 200, contentType: "text/css", body: "" }));
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`pageerror: ${String(error).slice(0, 300)}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text().slice(0, 300)}`);
  });
  page.on("requestfailed", (request) => errors.push(`requestfailed: ${request.url().slice(0, 200)}`));
  const query = new URLSearchParams({ mode: "compact", theme, thread: "compact-names" });
  await page.goto(`${base}/dev-cards/gallery-thread-layout.html?${query}`, { waitUntil: "load", timeout: 60_000 });
  await page.addStyleTag({ content: SANS });
  await page.waitForFunction(() => document.body.innerText.includes("Will do. I'll kick off the roll at 01:00"), { timeout: 60_000 });
  await sleep(600);

  const composer = page.locator("textarea").first();
  await composer.click();
  const draft = "Holding steady while a teammate posts";
  await composer.fill(draft);
  await sleep(200);

  const snapshot = async () =>
    page.evaluate(() => {
      const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
      const isInsideTeamCard = (el) => Boolean(el.closest(".group")?.querySelector("[data-team-chat-body]"));
      const ta = document.querySelector("textarea");
      const r = ta?.getBoundingClientRect();
      const firstReply = [...document.querySelectorAll("p")].find((p) => p.textContent?.includes("Checked with Lumi"));
      const fr = firstReply?.getBoundingClientRect();
      const names = [...document.querySelectorAll("button[title$=\"'s page\"], .text-xs.font-semibold")]
        .filter((el) => visible(el) && !isInsideTeamCard(el))
        .map((el) => (el.textContent ?? "").trim())
        .filter(Boolean);
      return {
        focused: document.activeElement === ta,
        value: ta?.value ?? null,
        selectionStart: ta?.selectionStart ?? null,
        composerBox: r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null,
        firstReplyTop: fr ? fr.top : null,
        chips: document.querySelectorAll("[data-team-chat-chip]").length,
        names: [...new Set(names)],
      };
    });

  const before = await snapshot();
  await page.evaluate(() => window.__galleryPushTeammate?.());
  await sleep(400);
  const after = await snapshot();

  const checks = [];
  const expect = (name, ok) => checks.push({ name, ok: Boolean(ok) });
  expect("no console error, page error or failed request", errors.length === 0);
  expect("composer kept focus on live teammate message", before.focused && after.focused);
  expect("composer kept exact typed text and caret", after.value === draft && after.selectionStart === before.selectionStart);
  expect(
    "composer bounding box did not move",
    Boolean(
      before.composerBox &&
        after.composerBox &&
        Math.abs(after.composerBox.x - before.composerBox.x) <= 0.5 &&
        Math.abs(after.composerBox.y - before.composerBox.y) <= 0.5 &&
        Math.abs(after.composerBox.w - before.composerBox.w) <= 0.5 &&
        Math.abs(after.composerBox.h - before.composerBox.h) <= 0.5,
    ),
  );
  expect(
    "existing reply above did not shift vertically",
    before.firstReplyTop !== null && after.firstReplyTop !== null && Math.abs(after.firstReplyTop - before.firstReplyTop) <= 0.5,
  );
  expect("live teammate message attached as a chip", after.chips === before.chips + 1);
  expect("operator and own agent names stay hidden after live teammate message", !after.names.includes("Sam") && !after.names.includes("Mai"));
  expect("other agent name (Lumi) still shows", after.names.includes("Lumi"));

  result.cases[key] = { before, after, errors, checks };
  if (expecting) for (const item of checks) if (!item.ok) result.failures.push(`${key}: ${item.name}`);
  await context.close();
}

for (const thread of ["compact-names", "silent-stack", "guided", "frank", "running", "starting", "steps", "solo"]) {
  for (const mode of ["show", "compact", "hide"]) {
    for (const view of ["page", "phone", "beside"]) await check(thread, mode, view, false, "light");
  }
}
for (const thread of ["compact-names", "frank", "steps"]) {
  for (const mode of ["compact", "hide"]) {
    for (const view of ["page", "phone", "beside"]) await check(thread, mode, view, true, "light");
  }
}
// Dark theme coverage for compact-names across desktop, phone, and beside (compact, show, and opened).
for (const mode of ["show", "compact", "hide"]) {
  for (const view of ["page", "phone", "beside"]) await check("compact-names", mode, view, false, "dark");
}
for (const view of ["page", "phone"]) {
  await check("compact-names", "compact", view, true, "dark");
}
// Input stability under live teammate arrival (D-bfd604cdaa2b): light, dark, and phone width.
for (const theme of ["light", "dark"]) {
  for (const view of ["page", "phone"]) await checkInputStability(theme, view);
}
await browser.close();
result.ok = result.failures.length === 0;
writeFileSync(path.join(out, `${label}-check.json`), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({ label, ok: result.ok, failures: result.failures, cases: Object.keys(result.cases).length }, null, 2));
process.exit(result.ok || !expecting ? 0 : 1);
