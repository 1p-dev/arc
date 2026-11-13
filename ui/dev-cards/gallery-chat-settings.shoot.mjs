/**
 * Shots and keyboard checks of the chat settings gallery (gallery-chat-settings.tsx). Run vite from `ui/` on a free
 * port first (`VITE_NO_HTTPS=1 npx vite --port 3431 --strictPort`), then, from `ui/`:
 *
 *   node dev-cards/gallery-chat-settings.shoot.mjs http://127.0.0.1:3431 ../.local/chat-settings-shots
 *
 * It writes, light and dark where it says so: the bar with the gear, the actions menu with its item, the information
 * panel with its link, the modal on the Compaction tab (settings and past compactions), the modal with a second tab
 * (`?tabs=2`, the rail on a desktop and the strip on a phone), a clamped value, idle not
 * applying, idle with the timer's checks, a brand-new chat, a channel that shows part of the history, a chat in a mode
 * that manages its own context, a past compaction opened, "Compact now" in progress, a read-only chat, the chat's own
 * compaction result opened for each thing that can start a compaction (gallery-compaction-result.tsx), and the phone's
 * width. It prints
 * `result.json` to the console: the keyboard and focus checks (Tab stays in the modal, Escape closes it and focus goes
 * back to what opened it, from the gear, the actions menu and the information link, the arrow keys move down the rail
 * of two tabs) and every console error. The layout's boxes are measured by e2e/chat-settings-layout.spec.ts. The
 * browser is Playwright's own Chromium (`npx playwright install chromium`).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:3431";
const out = path.resolve(process.argv[3] ?? "chat-settings-shots");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-gpu"] });
const result = { base, at: new Date().toISOString(), checks: {}, consoleErrors: [] };

const url = (query) => `${base}/dev-cards/gallery-chat-settings.html?${new URLSearchParams(query)}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function open(context, query) {
  const page = await context.newPage();
  page.on("pageerror", (error) => result.consoleErrors.push(String(error).slice(0, 300)));
  page.on("console", (message) => {
    if (message.type() === "error") result.consoleErrors.push(message.text().slice(0, 300));
  });
  // The first load compiles the page on demand.
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await page.goto(url(query), { waitUntil: "load", timeout: 60_000 });
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await sleep(2000);
    }
  }
  await page.waitForSelector('[data-testid="chat-header-controls"]', { timeout: 60_000 });
  await sleep(400);
  return page;
}

const dialogOf = (page) => page.locator("[data-chat-settings-dialog]");
const panelOf = (page) => dialogOf(page).getByRole("tabpanel");

async function openModal(context, query) {
  const page = await open(context, { ...query, settings: "compaction" });
  await dialogOf(page).getByRole("heading", { name: "When to compact" }).waitFor({ timeout: 30_000 });
  await dialogOf(page).getByRole("heading", { name: /Past compactions/ }).waitFor({ timeout: 30_000 });
  await sleep(500);
  // Opened from the address, focus lands on the open tab with no press before it, which a browser shows with the
  // keyboard ring. A person opens it with a press (the gear, a tap), which leaves no ring: press the title, which
  // takes focus off the tab, then the open tab, as a pointer does.
  await dialogOf(page).locator("h2").first().click();
  await dialogOf(page).locator("[role=tab][aria-selected=true]").click();
  await sleep(150);
  return page;
}

async function scrollPanelTo(page, selector) {
  await page.evaluate((sel) => {
    const panel = document.querySelector("[data-chat-settings-dialog] [role=tabpanel]");
    const target = [...document.querySelectorAll("[data-chat-settings-dialog] h3, [data-chat-settings-dialog] h4")].find((node) =>
      node.textContent.trim().startsWith(sel),
    );
    if (panel && target) panel.scrollTop = target.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop - 12;
  }, selector);
  await sleep(250);
}

async function shoot(page, name, target) {
  const file = path.join(out, `${name}.png`);
  if (target === "page") await page.screenshot({ path: file });
  else if (target) await page.screenshot({ path: file, clip: target });
  else await dialogOf(page).screenshot({ path: file });
  return file;
}

try {
  for (const theme of ["light", "dark"]) {
    const desktop = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: theme });

    // The bar, the actions menu and the information panel, with the modal closed.
    const bar = await open(desktop, { theme });
    await shoot(bar, `bar-${theme}`, { x: 0, y: 0, width: 460, height: 64 });
    await bar.getByRole("button", { name: "Chat actions" }).click();
    await bar.getByRole("menuitem", { name: "Chat settings…" }).waitFor();
    await sleep(250);
    await shoot(bar, `actions-menu-${theme}`, { x: 0, y: 0, width: 460, height: 440 });
    await bar.keyboard.press("Escape");
    await bar.getByRole("button", { name: "Chat information" }).click();
    await bar.getByRole("link", { name: "Chat settings" }).waitFor();
    await sleep(250);
    await shoot(bar, `info-panel-link-${theme}`, { x: 0, y: 0, width: 460, height: 440 });
    await bar.close();

    // The modal on the Compaction tab, settings first and then the past compactions.
    const modal = await openModal(desktop, { theme });
    await shoot(modal, `modal-settings-${theme}`, "page");
    await scrollPanelTo(modal, "Past compactions");
    await shoot(modal, `modal-past-compactions-${theme}`, "page");
    await modal.locator("[data-past-compaction]").first().getByRole("button").click();
    await sleep(400);
    await scrollPanelTo(modal, "Past compactions");
    await shoot(modal, `modal-past-compaction-open-${theme}`, "page");
    await modal.close();

    // A second tab: the rail with two rows, and the stand-in tab open.
    const two = await openModal(desktop, { theme, tabs: "2" });
    await shoot(two, `modal-two-tabs-${theme}`, "page");
    await two.locator("[data-chat-settings-dialog]").getByRole("tab", { name: "Pinned items" }).click();
    await sleep(300);
    await shoot(two, `modal-two-tabs-second-${theme}`, "page");
    await two.close();

    if (theme === "light") {
      const clamped = await openModal(desktop, { theme, scenario: "clamped" });
      await shoot(clamped, `modal-clamped-${theme}`, "page");
      await scrollPanelTo(clamped, "Summary size");
      await shoot(clamped, `modal-clamped-summary-${theme}`, "page");
      await clamped.close();

      const idle = await openModal(desktop, { theme, scenario: "idle" });
      await scrollPanelTo(idle, "While idle");
      await shoot(idle, `modal-idle-not-applying-${theme}`, "page");
      await idle.close();

      const unknown = await openModal(desktop, { theme, scenario: "unknown" });
      await scrollPanelTo(unknown, "While idle");
      await shoot(unknown, `modal-idle-cache-unknown-${theme}`, "page");
      await unknown.close();

      // Idle with the timer's next and last check, a brand-new chat, a channel that shows part of the history, and
      // a mode that manages its own context.
      const checks = await openModal(desktop, { theme });
      await scrollPanelTo(checks, "While idle");
      await shoot(checks, `modal-idle-checks-${theme}`, "page");
      await checks.close();

      for (const name of ["fresh", "limited", "native"]) {
        const page = await openModal(desktop, { theme, scenario: name });
        await scrollPanelTo(page, "While idle");
        await shoot(page, `modal-idle-${name}-${theme}`, "page");
        await page.close();
      }

      // "Compact now" stands at the top of the tab, so its progress is shot without scrolling.
      const progress = await openModal(desktop, { theme });
      await progress.getByRole("button", { name: "Compact now" }).click();
      await progress.getByRole("button", { name: "Compacting…" }).waitFor();
      await sleep(300);
      await shoot(progress, `modal-compact-now-in-progress-${theme}`, "page");
      await progress.close();

      const turn = await openModal(desktop, { theme, scenario: "turn" });
      await turn.getByRole("button", { name: "Compact now" }).click();
      await turn.getByRole("button", { name: "Compacting…" }).waitFor();
      await sleep(300);
      await shoot(turn, `modal-compact-now-waiting-for-turn-${theme}`, "page");
      await turn.close();

      const readOnly = await openModal(desktop, { theme, readonly: "1" });
      await shoot(readOnly, `modal-read-only-${theme}`, "page");
      await readOnly.close();

      const empty = await openModal(desktop, { theme, scenario: "empty" });
      await scrollPanelTo(empty, "Past compactions");
      await shoot(empty, `modal-no-past-compactions-${theme}`, "page");
      await empty.close();
    }
    await desktop.close();

    // The phone: the bar, then the modal.
    const phone = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      colorScheme: theme,
    });
    const phoneBar = await open(phone, { theme });
    await shoot(phoneBar, `phone-bar-${theme}`, { x: 0, y: 0, width: 390, height: 72 });
    await phoneBar.close();
    const phoneModal = await openModal(phone, { theme });
    await shoot(phoneModal, `phone-modal-settings-${theme}`, "page");
    await scrollPanelTo(phoneModal, "Past compactions");
    await shoot(phoneModal, `phone-modal-past-compactions-${theme}`, "page");
    await phoneModal.close();
    const phoneTwo = await openModal(phone, { theme, tabs: "2" });
    await shoot(phoneTwo, `phone-modal-two-tabs-${theme}`, "page");
    await phoneTwo.close();
    await phone.close();
  }

  // Keyboard and focus, light theme at the desktop's width.
  const keys = await browser.newContext({ viewport: { width: 1280, height: 860 } });

  const focusInside = (page) =>
    page.evaluate(() => Boolean(document.activeElement?.closest("[data-chat-settings-dialog]")));
  const focusedName = (page) =>
    page.evaluate(() => {
      const element = document.activeElement;
      return element ? element.getAttribute("aria-label") ?? element.textContent?.trim().slice(0, 40) ?? element.tagName : null;
    });

  // From the gear: the focus goes in, Tab never leaves, Escape closes and focus is back on the gear.
  const gear = await open(keys, {});
  await gear.getByRole("button", { name: "Chat settings" }).focus();
  await gear.keyboard.press("Enter");
  await dialogOf(gear).getByRole("heading", { name: "When to compact" }).waitFor({ timeout: 30_000 });
  await sleep(500);
  result.checks.gearOpensAndFocusesInside = await focusInside(gear);
  let stayed = true;
  const visited = [];
  for (let i = 0; i < 40; i += 1) {
    await gear.keyboard.press("Tab");
    stayed = stayed && (await focusInside(gear));
    visited.push(await focusedName(gear));
  }
  result.checks.tabNeverLeavesTheModal = stayed;
  result.checks.tabVisited = [...new Set(visited)].slice(0, 30);
  for (let i = 0; i < 40; i += 1) {
    await gear.keyboard.press("Shift+Tab");
    stayed = stayed && (await focusInside(gear));
  }
  result.checks.shiftTabNeverLeavesTheModal = stayed;
  await gear.keyboard.press("Escape");
  await dialogOf(gear).waitFor({ state: "detached" });
  await sleep(300);
  result.checks.escapeClosesAndFocusIsBackOnTheGear = (await focusedName(gear)) === "Chat settings";
  result.checks.addressAfterClose = await gear.evaluate(() => window.location.search);

  // From the actions menu by keyboard.
  await gear.getByRole("button", { name: "Chat actions" }).focus();
  await gear.keyboard.press("Enter");
  await gear.getByRole("menuitem", { name: "Chat settings…" }).waitFor();
  await gear.getByRole("menuitem", { name: "Chat settings…" }).focus();
  await gear.keyboard.press("Enter");
  await dialogOf(gear).getByRole("heading", { name: "When to compact" }).waitFor({ timeout: 30_000 });
  await sleep(400);
  result.checks.menuItemOpensAndFocusesInside = await focusInside(gear);
  await gear.keyboard.press("Escape");
  await dialogOf(gear).waitFor({ state: "detached" });
  await sleep(300);
  result.checks.escapeFromMenuItemReturnsFocusToTheDots = (await focusedName(gear)) === "Chat actions";

  // From the information panel's link.
  await gear.getByRole("button", { name: "Chat information" }).focus();
  await gear.keyboard.press("Enter");
  await gear.getByRole("link", { name: "Chat settings" }).waitFor();
  await gear.getByRole("link", { name: "Chat settings" }).focus();
  await gear.keyboard.press("Enter");
  await dialogOf(gear).getByRole("heading", { name: "When to compact" }).waitFor({ timeout: 30_000 });
  await sleep(400);
  result.checks.linkOpensAndFocusesInside = await focusInside(gear);
  await gear.keyboard.press("Escape");
  await dialogOf(gear).waitFor({ state: "detached" });
  await sleep(300);
  result.checks.escapeFromLinkReturnsFocusToTheInfoButton = (await focusedName(gear)) === "Chat information";

  // The tab strip: labelled, and the open tab named.
  const strip = await openModal(keys, {});
  result.checks.tabsAreLabelled = await strip.evaluate(() => {
    const list = document.querySelector("[data-chat-settings-dialog] [role=tablist]");
    const tab = document.querySelector("[data-chat-settings-dialog] [role=tab]");
    const panel = document.querySelector("[data-chat-settings-dialog] [role=tabpanel]");
    return {
      listLabel: list?.getAttribute("aria-label") ?? null,
      tab: tab?.textContent ?? null,
      selected: tab?.getAttribute("aria-selected") ?? null,
      panelLabelledBy: panel?.getAttribute("aria-labelledby") === tab?.id,
    };
  });
  result.checks.tabRailStyles = await strip.evaluate(() => {
    const read = (element, names) => (element ? Object.fromEntries(names.map((name) => [name, getComputedStyle(element)[name]])) : null);
    const box = (element) => {
      const rect = element?.getBoundingClientRect();
      return rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
    };
    const list = document.querySelector("[data-chat-settings-dialog] [role=tablist]");
    const tab = document.querySelector("[data-chat-settings-dialog] [role=tab]");
    const focused = document.activeElement;
    return {
      focused: focused ? { tag: focused.tagName, role: focused.getAttribute("role"), text: focused.textContent?.slice(0, 30) } : null,
      list: { orientation: list?.getAttribute("aria-orientation") ?? null, box: box(list) },
      tab: {
        ...read(tab, ["backgroundColor", "color", "height", "borderRadius", "outlineStyle", "outlineWidth", "outlineColor", "outlineOffset", "boxShadow"]),
        box: box(tab),
      },
      rail: read(document.querySelector("[data-chat-settings-nav]"), ["backgroundColor", "width"]),
      pane: read(document.querySelector("[data-chat-settings-dialog]"), ["backgroundColor", "width", "height", "borderTopLeftRadius"]),
    };
  });
  result.checks.dialogIsNamed = await strip.evaluate(() => {
    const dialog = document.querySelector("[data-chat-settings-dialog]");
    const title = document.getElementById(dialog?.getAttribute("aria-labelledby") ?? "");
    return { role: dialog?.getAttribute("role") ?? null, title: title?.textContent ?? null };
  });
  await strip.close();

  // The rail of two tabs: the arrow keys move down and up it, and the pane follows.
  const rail = await openModal(keys, { tabs: "2" });
  const railDialog = rail.locator("[data-chat-settings-dialog]");
  await railDialog.getByRole("tab", { name: "Compaction" }).focus();
  await rail.keyboard.press("ArrowDown");
  await sleep(200);
  result.checks.arrowDownOpensTheSecondTab =
    (await focusedName(rail)) === "Pinned items" &&
    (await railDialog.locator("[data-chat-settings-pane-title]").textContent()) === "Pinned items";
  await rail.keyboard.press("ArrowUp");
  await sleep(200);
  result.checks.arrowUpOpensTheFirstTab = (await railDialog.locator("[data-chat-settings-pane-title]").textContent()) === "Compaction";
  await rail.close();
  await keys.close();

  // The chat's own compaction result (task 4.3): a card for each thing that can start a compaction, and a divider, each
  // opened to say what started it (gallery-compaction-result.tsx).
  for (const theme of ["light", "dark"]) {
    const results = await browser.newContext({ viewport: { width: 760, height: 1500 }, deviceScaleFactor: 2 });
    const page = await results.newPage();
    page.on("pageerror", (error) => result.consoleErrors.push(String(error).slice(0, 300)));
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        await page.goto(`${base}/dev-cards/gallery-compaction-result.html?theme=${theme}`, { waitUntil: "load", timeout: 60_000 });
        break;
      } catch (error) {
        if (attempt === 29) throw error;
        await sleep(2000);
      }
    }
    await page.getByRole("button", { name: /Context compacted/ }).first().waitFor({ timeout: 60_000 });
    for (const pill of await page.getByRole("button", { name: /Context compacted/ }).all()) await pill.click();
    await page.locator("[data-compaction-started-by]").first().waitFor({ timeout: 30_000 });
    await sleep(600);
    result.checks[`compactionResultStarters-${theme}`] = await page
      .locator("[data-case]")
      .evaluateAll((sections) => sections.map((section) => [section.dataset.case, section.querySelector("[data-compaction-started-by] dd")?.textContent ?? null]));
    await shoot(page, `chat-compaction-result-${theme}`, "page");
    await results.close();
  }

  // The open tab as the modal opens, four times as large, so its focus ring can be counted.
  const zoom = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 4 });
  const zoomed = await openModal(zoom, {});
  // The keyboard's ring: Tab away and back.
  await zoomed.keyboard.press("Tab");
  await zoomed.keyboard.press("Shift+Tab");
  await sleep(150);
  const tabBox = await zoomed.locator("[data-chat-settings-dialog] [role=tab]").first().boundingBox();
  await shoot(zoomed, "tab-focus-zoom-light", { x: tabBox.x - 12, y: tabBox.y - 12, width: tabBox.width + 24, height: tabBox.height + 24 });
  await zoom.close();
} finally {
  result.finishedAt = new Date().toISOString();
  writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 2));
  console.log(`RESULT_JSON ${JSON.stringify(result)}`);
  await browser.close();
}
