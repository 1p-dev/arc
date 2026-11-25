/**
 * Shoots the Admin > Harnesses gallery (gallery-admin-harnesses.tsx): Claude Code with two accounts, one cooling; a list
 * of every kind of row (a family account, a billing key with its yes, one held for the operator's OK, one the harness's
 * models do not come from, one turned off, one signed out); its option at a limit set to Wait; a live session waiting
 * for an account; and a harness with nothing yet, each whole at a desktop width and at 390 px on a touch device in
 * light and dark, then Codex's tab, the loading and error states. Then the list's edits, each at both widths in both
 * themes, with the writes the fake gateway received checked: an add of a plan account (at once) and of an account that
 * bills (the ask-once dialog first, nothing sent until its yes), Remove, a drag and the grip's menu to reorder, a
 * refused order put back with a toast, Allow on an account held for the OK, and the chat card an agent raises to add
 * an account that bills. A few presses besides (Clear cooldown, Wait). It also checks what a screenshot cannot: every
 * control has a name, nothing scrolls sideways, and on a phone every button and link on the page is at least 44 px to
 * a finger.
 * The Admin menu is shot too, from the Admin menu gallery, with Harnesses on its row after Accounts. Run vite from
 * `ui/` on a free port, then:
 *
 *   node dev-cards/gallery-admin-harnesses.shoot.mjs http://127.0.0.1:3434 /path/to/out
 *
 * Meant for a runner (RUN_ON_IMAGE=browser): never start vite on the dev machine. Exits 1 when a check fails.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3434";
const out = process.argv[3] ?? "shots";
mkdirSync(out, { recursive: true });

// The four the brief names, then the rest. [file name, query]
const SHOTS = [
  ["claude-two-accounts-one-resting", "harness=claude&state=full"],
  ["claude-every-kind-of-row", "harness=claude&state=mixed"],
  ["claude-on-limit-wait", "harness=claude&state=wait"],
  ["claude-session-waiting", "harness=claude&state=waiting"],
  ["claude-empty", "harness=claude&state=empty"],
];
const EXTRA = [
  ["codex-two-accounts-one-resting", "harness=codex&state=full"],
  ["opencode-empty", "harness=opencode&state=empty"],
  ["claude-loading", "harness=claude&state=loading"],
  ["claude-error", "harness=claude&state=error"],
];
const SIZES = [
  ["desktop", 1280, 900, false],
  ["phone", 390, 844, true],
];
const failures = [];
const browser = await chromium.launch({ args: ["--no-first-run", "--disable-gpu"] });
// A coarse pointer, as a phone has, so the pages' touch sizes apply.
const phoneBrowser = await chromium.launch({
  args: ["--no-first-run", "--disable-gpu", "--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1"],
});

async function open(context, query) {
  const tab = await context.newPage();
  const errors = [];
  tab.on("pageerror", (error) => errors.push(String(error)));
  tab.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await tab.goto(`${base}/dev-cards/gallery-admin-harnesses.html?${query}`, { waitUntil: "networkidle" });
  await tab.waitForSelector("body[data-gallery-ready]");
  await tab.evaluate(() => document.fonts.ready);
  await tab.waitForTimeout(400);
  return { tab, errors };
}

/** The whole page: the scroll container's height becomes the viewport's, so nothing below the fold is cut. */
async function shootWhole(tab, width, file) {
  const height = await tab.evaluate(() => {
    const scroller = document.querySelector(".page-backdrop");
    return Math.max(scroller?.scrollHeight ?? 0, document.body.scrollHeight);
  });
  await tab.setViewportSize({ width, height: Math.min(Math.max(height, 600), 7000) });
  await tab.waitForTimeout(200);
  await tab.screenshot({ path: path.join(out, file) });
  console.log("wrote", file);
}

/** What a screenshot cannot show: names, sideways scroll, and on a phone the targets' reach. */
async function checks(tab, tag, phone) {
  const result = await tab.evaluate((isPhone) => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    };
    const named = (el) =>
      (el.getAttribute("aria-label") ?? "").trim() ||
      (el.getAttribute("aria-labelledby") ? "labelled" : "") ||
      (el.textContent ?? "").trim() ||
      (el.getAttribute("title") ?? "").trim();
    // The page's own body (it marks itself for its assistant); the header's shared Explain button and the tab strip
    // are not this page's to change.
    const root = document.querySelector("[data-gallery-page] [data-assist-surface]") ?? document.querySelector("[data-gallery-page]");
    const controls = [...root.querySelectorAll('button, a[href], input, [role="button"], [role="radio"], [role="switch"]')].filter(visible);
    const unnamed = controls.filter((el) => !(el.tagName === "INPUT" ? el.getAttribute("aria-label") || el.closest("label") : named(el))).map((el) => el.outerHTML.slice(0, 120));
    const small = isPhone
      ? controls
          .filter((el) => el.getAttribute("role") !== "radio" && el.tagName !== "INPUT")
          // The Model section is the shared routing list, whose own buttons are the agent page's too.
          .filter((el) => !el.closest("[data-harness-model]"))
          // A switch takes its press on a layer round it (`SWITCH_REACH_CLASS`, its `::after`), counted here.
          .filter((el) => {
            const after = el.getAttribute("role") === "switch" ? getComputedStyle(el, "::after") : null;
            const reach = after && after.content !== "none" ? -2 * Math.min(0, parseFloat(after.top) || 0) : 0;
            return el.getBoundingClientRect().height + reach < 43.5;
          })
          .map((el) => `${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}`)
      : [];
    const scroller = document.querySelector(".page-backdrop");
    const overflow = Math.max(document.documentElement.scrollWidth - window.innerWidth, scroller ? scroller.scrollWidth - scroller.clientWidth : 0);
    return { unnamed, small, overflow };
  }, phone);
  console.log(JSON.stringify({ tag, ...result }));
  if (result.unnamed.length > 0) failures.push(`${tag}: unnamed controls ${result.unnamed.join(" | ")}`);
  if (result.small.length > 0) failures.push(`${tag}: targets under 44 px ${result.small.join(", ")}`);
  if (result.overflow > 1) failures.push(`${tag}: scrolls sideways by ${result.overflow}px`);
}

for (const [size, width, height, touch] of SIZES) {
  const context = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const [name, query] of [...SHOTS, ...EXTRA]) {
    for (const theme of name.endsWith("loading") || name.endsWith("error") ? ["light"] : ["light", "dark"]) {
      const { tab, errors } = await open(context, `${query}&theme=${theme}`);
      const tag = `${name}-${size}-${theme}`;
      if (!name.endsWith("loading")) await checks(tab, tag, touch);
      await shootWhole(tab, width, `${tag}.png`);
      if (errors.length > 0) failures.push(`${tag}: ${errors.join(" | ")}`);
      await tab.close();
    }
  }
  await context.close();
}

// ── The list's edits: each at both widths in both themes, with what the fake gateway received checked ────────────────
const poolWrites = (tab) =>
  tab.evaluate(() => window.__writes.filter((w) => w.method.startsWith("harnesses.pool.")).map((w) => ({ method: w.method, ...w.params })));
const rowIds = (tab) => tab.evaluate(() => [...document.querySelectorAll("[data-harness-accounts] [data-routing-row]")].map((el) => el.getAttribute("data-routing-row")));
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** A shot of the page as it stands, the viewport as it is (an open popover, a dialog or a sheet is over the page). */
async function shootNow(tab, tag, name) {
  await tab.waitForTimeout(450);
  await tab.screenshot({ path: path.join(out, `${tag}-${name}.png`) });
  console.log("wrote", `${tag}-${name}.png`);
}

/** The grip's menu: a tap on the grip that is not a drag opens it (a click here, since a tap is one). */
async function openGripMenu(tab, profileId) {
  await tab.locator(`[data-routing-grip="${profileId}"]`).click();
  await tab.getByRole("menu").waitFor();
}

/** A drag from a row's grip to below another row's, by the mouse (the drag is Pointer Events, so a mouse is enough). */
async function dragBelow(tab, fromId, toId) {
  const grip = await tab.locator(`[data-routing-grip="${fromId}"]`).boundingBox();
  const target = await tab.locator(`[data-routing-row="${toId}"]`).boundingBox();
  await tab.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await tab.mouse.down();
  const toY = target.y + target.height - 4;
  for (let step = 1; step <= 12; step++) await tab.mouse.move(grip.x + grip.width / 2, grip.y + ((toY - grip.y) * step) / 12);
  await tab.mouse.up();
}

for (const [size, width, height, touch] of SIZES) {
  const sized = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
  for (const theme of ["light", "dark"]) {
    const tag = (name) => `${name}-${size}-${theme}`;
    const fail = (name, why) => failures.push(`${tag(name)}: ${why}`);

    {
      // An account that cannot bill goes in at once, to the end, with the phrase the picker showed.
      const { tab, errors } = await open(sized, `harness=claude&state=full&theme=${theme}`);
      await tab.getByRole("button", { name: "Add account" }).click();
      await tab.locator('[data-pool-addable="gemini:personal"]').waitFor();
      await shootNow(tab, tag("add-picker"), "open");
      await tab.locator('[data-pool-addable="gemini:personal"]').click();
      await tab.locator('[data-routing-row="gemini:personal"]').waitFor();
      const wrote = await poolWrites(tab);
      if (!sameJson(wrote, [{ method: "harnesses.pool.add", harness: "claude", profileId: "gemini:personal", phrase: "in_your_plan" }])) fail("add-plan", `wrote ${JSON.stringify(wrote)}`);
      if ((await tab.getByRole("alertdialog").count()) > 0) fail("add-plan", "a plan account opened the dialog");
      if ((await rowIds(tab)).at(-1) !== "gemini:personal") fail("add-plan", "it did not land at the end");
      await checks(tab, tag("after-add-plan"), touch);
      if (errors.length > 0) fail("add-plan", errors.join(" | "));
      await tab.close();
    }

    {
      // An account that bills opens the ask-once dialog first, and nothing is sent until its yes; the row then wears its mark.
      const { tab, errors } = await open(sized, `harness=claude&state=full&theme=${theme}`);
      await tab.getByRole("button", { name: "Add account" }).click();
      await tab.locator('[data-pool-addable="anthropic:team-key"]').click();
      await tab.getByRole("alertdialog").waitFor();
      if ((await poolWrites(tab)).length !== 0) fail("add-billing", "sent before the yes");
      await shootNow(tab, tag("add-billing-yes"), "dialog");
      await tab.getByRole("button", { name: "Not now" }).click();
      await tab.getByRole("alertdialog").waitFor({ state: "detached" });
      if ((await poolWrites(tab)).length !== 0) fail("add-billing", "Not now still sent an add");
      await tab.getByRole("button", { name: "Add account" }).click();
      await tab.locator('[data-pool-addable="anthropic:team-key"]').click();
      await tab.getByRole("button", { name: "Add to Claude Code" }).click();
      await tab.locator('[data-routing-row="anthropic:team-key"]').waitFor();
      const wrote = await poolWrites(tab);
      if (!sameJson(wrote, [{ method: "harnesses.pool.add", harness: "claude", profileId: "anthropic:team-key", phrase: "pay_per_use" }])) fail("add-billing", `wrote ${JSON.stringify(wrote)}`);
      const billed = await tab.locator('[data-routing-row="anthropic:team-key"] [data-billing="pay_per_use"]').count();
      if (billed !== 1) fail("add-billing", "the row does not wear Pay per use");
      await tab.getByText(/You allowed it on /).waitFor();
      await checks(tab, tag("after-add-billing"), touch);
      await shootWhole(tab, width, `${tag("add-billing-after")}.png`);
      if (errors.length > 0) fail("add-billing", errors.join(" | "));
      await tab.close();
    }

    {
      // The grip is dragged: the whole order is sent, and the page keeps it.
      const { tab, errors } = await open(sized, `harness=claude&state=mixed&theme=${theme}`);
      // Tall enough that both rows are on screen, so the drag never waits on the list scrolling under it.
      await tab.setViewportSize({ width, height: 1800 });
      await tab.waitForTimeout(300);
      await dragBelow(tab, "anthropic:work", "anthropic:work-key");
      await tab.waitForFunction(() => window.__writes.some((w) => w.method === "harnesses.pool.order"));
      const wrote = await poolWrites(tab);
      const want = ["anthropic:work-key", "anthropic:work", "anthropic:held-key", "openai:key", "anthropic:old-seat", "anthropic:lapsed"];
      if (!(wrote.length === 1 && wrote[0].method === "harnesses.pool.order" && sameJson(wrote[0].order, want))) fail("reorder-drag", `wrote ${JSON.stringify(wrote)}`);
      await tab.waitForTimeout(400);
      if (!sameJson(await rowIds(tab), want)) fail("reorder-drag", `shows ${JSON.stringify(await rowIds(tab))}`);
      await shootWhole(tab, width, `${tag("reorder-after-drag")}.png`);
      if (errors.length > 0) fail("reorder-drag", errors.join(" | "));
      await tab.close();
    }

    {
      // The same by the grip's menu, for anyone who does not drag.
      const { tab, errors } = await open(sized, `harness=claude&state=mixed&theme=${theme}`);
      await openGripMenu(tab, "anthropic:work");
      await shootNow(tab, tag("reorder-menu"), "open");
      await tab.getByRole("menuitem", { name: "Move later in the order" }).click();
      await tab.waitForFunction(() => window.__writes.some((w) => w.method === "harnesses.pool.order"));
      const wrote = await poolWrites(tab);
      if (!(wrote.length === 1 && wrote[0].order[0] === "anthropic:work-key" && wrote[0].order[1] === "anthropic:work" && wrote[0].order.length === 6)) fail("reorder-menu", `wrote ${JSON.stringify(wrote)}`);
      if (errors.length > 0) fail("reorder-menu", errors.join(" | "));
      await tab.close();
    }

    {
      // A refused order is put back, with a toast that says why.
      const { tab, errors } = await open(sized, `harness=claude&state=mixed&refuse=order&theme=${theme}`);
      const before = await rowIds(tab);
      await openGripMenu(tab, "anthropic:work");
      await tab.getByRole("menuitem", { name: "Move later in the order" }).click();
      await tab.getByText(/Couldn't change the order of Claude Code's accounts/).waitFor();
      await tab.waitForTimeout(400);
      if (!sameJson(await rowIds(tab), before)) fail("reorder-refused", "the order was not put back");
      await shootNow(tab, tag("reorder-refused"), "toast");
      if (errors.some((message) => !/status of 4\d\d|Failed to load resource/.test(message))) fail("reorder-refused", errors.join(" | "));
      await tab.close();
    }

    {
      // Remove: out at once by id, it says it stays out, and it is offered again in Add.
      const { tab, errors } = await open(sized, `harness=claude&state=full&theme=${theme}`);
      await tab.getByRole("button", { name: "Options for Spare team seat" }).click();
      await tab.getByRole("menuitem", { name: "Remove from Claude Code" }).click();
      await tab.locator('[data-routing-row="anthropic:spare"]').waitFor({ state: "detached" });
      const wrote = await poolWrites(tab);
      if (!sameJson(wrote, [{ method: "harnesses.pool.remove", harness: "claude", profileId: "anthropic:spare" }])) fail("remove", `wrote ${JSON.stringify(wrote)}`);
      await tab.getByText(/stays out until you add it back/).waitFor();
      await tab.getByRole("button", { name: "Add account" }).click();
      if ((await tab.locator('[data-pool-addable="anthropic:spare"]').count()) !== 1) fail("remove", "the removed account is not offered in Add");
      await shootNow(tab, tag("remove-after"), "toast");
      if (errors.length > 0) fail("remove", errors.join(" | "));
      await tab.close();
    }

    {
      // Allow on an account held for the operator's OK: the same dialog, then an add that leaves it where it is.
      const { tab, errors } = await open(sized, `harness=claude&state=mixed&theme=${theme}`);
      await tab.getByRole("button", { name: "Allow Held API key" }).click();
      await tab.getByRole("alertdialog").waitFor();
      if ((await poolWrites(tab)).length !== 0) fail("allow", "sent before the yes");
      await tab.getByRole("button", { name: "Add to Claude Code" }).click();
      await tab.waitForFunction(() => window.__writes.some((w) => w.method === "harnesses.pool.add"));
      const wrote = await poolWrites(tab);
      if (!sameJson(wrote, [{ method: "harnesses.pool.add", harness: "claude", profileId: "anthropic:held-key", phrase: "pay_per_use" }])) fail("allow", `wrote ${JSON.stringify(wrote)}`);
      await tab.getByText("Needs your OK").waitFor({ state: "detached" });
      if (errors.length > 0) fail("allow", errors.join(" | "));
      await tab.close();
    }

    {
      // The chat card an agent raises to add an account that bills: the logo, the account and its mark, the place, who bills.
      const { tab, errors } = await open(sized, `view=card&theme=${theme}`);
      await tab.locator("[data-harness-pool-terms]").waitFor();
      const words = await tab.locator("[data-permission-request-state]").innerText();
      for (const want of ["Allow", "Not now", "Pay per use", "bills for this", "end of Claude Code's accounts"]) {
        if (!words.includes(want)) fail("card", `the card does not say "${want}"`);
      }
      if (words.includes("Approve")) fail("card", "the generic Approve is still there");
      const sideways = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (sideways > 1) fail("card", `scrolls sideways by ${sideways}px`);
      // The card alone, with a margin round it, as a thread shows it.
      await tab.locator("[data-gallery-page='harness-pool-card']").screenshot({ path: path.join(out, `${tag("harness-pool-card")}.png`) });
      console.log("wrote", `${tag("harness-pool-card")}.png`);
      if (errors.length > 0) fail("card", errors.join(" | "));
      await tab.close();
    }
  }
  await sized.close();
}

const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
const writes = (tab) => tab.evaluate(() => window.__writes.map((w) => ({ method: w.method, ...w.params })));

{
  // Reporting (A-1125-41a): both switches off by default; turning reporting on writes harnesses.settings.set and the
  // switch reads it back with Use default; the section alone at both widths and themes.
  for (const [size, width, height, touch] of SIZES) {
    for (const theme of ["light", "dark"]) {
      const sized = await (touch ? phoneBrowser : browser).newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, deviceScaleFactor: 2 });
      const { tab, errors } = await open(sized, `harness=claude&state=full&theme=${theme}`);
      const section = tab.locator("[data-harness-reporting]");
      const switches = () => tab.evaluate(() => [...document.querySelectorAll("[data-harness-setting-switch]")].map((el) => `${el.getAttribute("data-harness-setting-switch")}=${el.getAttribute("aria-checked")}`));
      const before = await switches();
      if (before.join(",") !== "reporting=false,connectors=false") failures.push(`reporting ${size} ${theme}: by default ${before.join(",")}`);
      await section.scrollIntoViewIfNeeded();
      await section.screenshot({ path: path.join(out, `claude-reporting-default-${size}-${theme}.png`) });
      console.log("wrote", `claude-reporting-default-${size}-${theme}.png`);
      await tab.locator("[data-harness-setting-switch='reporting']").click();
      await tab.getByRole("button", { name: "Use default" }).waitFor();
      const wrote = await tab.evaluate(() => window.__writes.filter((w) => w.method === "harnesses.settings.set").map((w) => w.params));
      console.log(JSON.stringify({ move: "reporting-on", size, theme, wrote, after: await switches() }));
      if (!(wrote.length === 1 && wrote[0].setting === "reporting" && wrote[0].value === "on")) failures.push(`reporting on wrote ${JSON.stringify(wrote)}`);
      await tab.waitForTimeout(300);
      await section.screenshot({ path: path.join(out, `claude-reporting-on-${size}-${theme}.png`) });
      console.log("wrote", `claude-reporting-on-${size}-${theme}.png`);
      if (errors.length > 0) failures.push(`reporting ${size} ${theme}: ${errors.join(" | ")}`);
      await sized.close();
    }
  }
}

{
  // Clear cooldown lifts that one account's cooldown by its profile id, and the row reads Ready after.
  const { tab } = await open(context, "harness=claude&state=full");
  await tab.getByRole("button", { name: "Clear the cooldown for Spare team seat" }).click();
  await tab.getByText("Cooling 2h 44m").waitFor({ state: "detached" });
  const wrote = await writes(tab);
  console.log(JSON.stringify({ move: "clear-cooldown", wrote }));
  if (!(wrote.length === 1 && wrote[0].method === "cooldowns.clear" && wrote[0].profileId === "anthropic:spare")) {
    failures.push(`clear cooldown wrote ${JSON.stringify(wrote)}`);
  }
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "claude-after-clear-rest-desktop.png") });
  console.log("wrote claude-after-clear-rest-desktop.png");
  await tab.close();
}

{
  // Wait is written into the harness's rule, and the control reads it back.
  const { tab } = await open(context, "harness=claude&state=full");
  await tab.getByRole("radio", { name: "Wait" }).click();
  await tab.getByRole("radio", { name: "Wait", checked: true }).waitFor();
  const wrote = await writes(tab);
  const rule = wrote[0]?.table?.rules?.find((r) => r.id === "harness-claude");
  console.log(JSON.stringify({ move: "wait", rule }));
  if (!(wrote.length === 1 && wrote[0].method === "routing.set" && rule?.onLimit === "wait" && rule?.use?.models?.[0] === "anthropic/claude-opus-5[high]")) {
    failures.push(`Wait wrote ${JSON.stringify(wrote)}`);
  }
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: path.join(out, "claude-after-wait-desktop.png") });
  console.log("wrote claude-after-wait-desktop.png");
  await tab.close();
}

{
  // A harness with no rule cannot be given an option at a limit yet: the control is held and says why.
  const { tab } = await open(context, "harness=claude&state=empty");
  const held = await tab.getByRole("radio", { name: "Wait" }).isDisabled();
  if (!held) failures.push("Wait was choosable before the harness had a model");
  await tab.close();
}

{
  // The Admin menu, with Harnesses on its row right after Accounts.
  const menu = await context.newPage();
  await menu.goto(`${base}/dev-cards/gallery-admin-sidebar.html?path=/admin/harnesses&collapsed=0`, { waitUntil: "networkidle" });
  await menu.locator('[data-nav-variant="admin"] a').first().waitFor();
  await menu.waitForTimeout(800);
  const labels = await menu.locator('[data-nav-variant="admin"] a').allTextContents();
  const at = labels.map((label) => label.trim());
  console.log(JSON.stringify({ menu: at.slice(at.indexOf("Accounts"), at.indexOf("Accounts") + 3) }));
  if (at[at.indexOf("Accounts") + 1] !== "Harnesses") failures.push(`Harnesses is not right after Accounts in the menu: ${at.join(", ")}`);
  await menu.screenshot({ path: path.join(out, "admin-menu-harnesses-desktop.png") });
  console.log("wrote admin-menu-harnesses-desktop.png");
  await menu.close();
}

await context.close();
await browser.close();
await phoneBrowser.close();
console.log(JSON.stringify({ failures }));
process.exit(failures.length > 0 ? 1 : 0);
