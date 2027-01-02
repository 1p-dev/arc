/**
 * Shots and bounding-box measurements of UpdatesChoiceDialog (gallery-updates-choice.html) in light theme:
 * - 1280x800 upgraded
 * - 1280x800 new installation
 * - 390x844 upgraded (stacked buttons + readable scrolling choices)
 * Plus a short-viewport check (1280x560 upgraded) and save-error visibility check without scrolling.
 *
 *   node dev-cards/gallery-updates-choice.shoot.mjs http://127.0.0.1:3491 /tmp/dialog-fit
 * Prints `SHOT <name> <base64>` per shot when SHOTS_AS_BASE64=1.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

const base = process.argv[2] ?? "http://127.0.0.1:3491";
const outDir = process.argv[3] ?? "shots";
mkdirSync(outDir, { recursive: true });

// On Linux runners where sans-serif can fall back to monospace, name a proportional face, sparing font-mono boxes.
const SANS =
  process.platform === "linux"
    ? 'body *:not(.font-mono):not(.font-mono *) { font-family: "Liberation Sans", "DejaVu Sans", Arial, Helvetica, sans-serif !important; }'
    : "";

function roundRect(r) {
  return {
    top: Math.round(r.top * 10) / 10,
    bottom: Math.round(r.bottom * 10) / 10,
    left: Math.round(r.left * 10) / 10,
    right: Math.round(r.right * 10) / 10,
    width: Math.round(r.width * 10) / 10,
    height: Math.round(r.height * 10) / 10,
  };
}

function inside(inner, outer) {
  return (
    inner.top >= outer.top - 0.5 &&
    inner.bottom <= outer.bottom + 0.5 &&
    inner.left >= outer.left - 0.5 &&
    inner.right <= outer.right + 0.5
  );
}

function emit(name, file) {
  if (process.env.SHOTS_AS_BASE64 !== "1") return;
  try {
    console.log(`SHOT ${name} ${readFileSync(file).toString("base64")}`);
  } catch {
    // No shot was taken.
  }
}

async function measureState(page) {
  return page.evaluate(() => {
    const dialog = document.querySelector("[data-updates-choice-dialog]");
    const footer = document.querySelector("[data-updates-choice-footer]");
    const scroller = dialog?.querySelector(".scrollbar-none");
    const buttons = [...(dialog?.querySelectorAll("button") ?? [])];
    const keepOff = buttons.find((b) => b.textContent?.trim() === "Turn both off");
    const save = buttons.find((b) => b.textContent?.trim() === "Save choices");
    const closeBtn = buttons.find((b) => b.getAttribute("aria-label") === "Close without choosing");
    const alert = dialog?.querySelector('[role="alert"]');
    const band = dialog?.querySelector("[data-window-band]");
    const r = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width, height: b.height };
    };
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      dialog: r(dialog),
      footer: r(footer),
      scroller: scroller
        ? {
            rect: r(scroller),
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
            scrollTop: scroller.scrollTop,
            overflows: scroller.scrollHeight > scroller.clientHeight,
          }
        : null,
      keepOff: r(keepOff),
      save: r(save),
      closeBtn: r(closeBtn),
      alert: r(alert),
      bandOpacity: band ? getComputedStyle(band).opacity : null,
      horizontalOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
}

const cases = [
  {
    name: "upgraded-1280x800",
    mode: "upgraded",
    width: 1280,
    height: 800,
    mobile: false,
    shot: "dialog-choice-upgraded-1280x800-light.png",
    checkScroll: true,
    checkError: true,
  },
  {
    name: "new-1280x800",
    mode: "new",
    width: 1280,
    height: 800,
    mobile: false,
    shot: "dialog-choice-new-1280x800-light.png",
    checkScroll: false,
    checkError: false,
  },
  {
    name: "upgraded-390x844",
    mode: "upgraded",
    width: 390,
    height: 844,
    mobile: true,
    shot: "dialog-choice-upgraded-390x844-light.png",
    checkScroll: true,
    checkError: true,
  },
  {
    name: "upgraded-1280x560-short",
    mode: "upgraded",
    width: 1280,
    height: 560,
    mobile: false,
    shot: null,
    checkScroll: true,
    checkError: true,
  },
];

const browser = await chromium.launch({
  headless: true,
  args: ["--no-first-run", "--disable-gpu", "--mute-audio"],
});

const results = [];
let failed = false;

try {
  for (const c of cases) {
    const context = await browser.newContext({
      viewport: { width: c.width, height: c.height },
      hasTouch: c.mobile,
      isMobile: c.mobile,
      colorScheme: "light",
      deviceScaleFactor: 1,
    });
    await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) =>
      route.fulfill({ status: 200, contentType: "text/css", body: "" }),
    );
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

    await page.goto(`${base}/dev-cards/gallery-updates-choice.html?mode=${c.mode}&fail=1`, {
      waitUntil: "networkidle",
    });
    if (SANS) await page.addStyleTag({ content: SANS });
    await page.waitForSelector("body[data-gallery-ready]", { state: "attached", timeout: 20000 });
    await page.locator("[data-updates-choice-dialog]").waitFor({ state: "visible", timeout: 20000 });
    await page.waitForTimeout(350);

    if (c.shot) {
      const shotPath = path.join(outDir, c.shot);
      await page.screenshot({ path: shotPath, fullPage: false });
      emit(c.name, shotPath);
    }

    const m = await measureState(page);
    const keepOffInDialog = m.keepOff && m.dialog ? inside(m.keepOff, m.dialog) : false;
    const saveInDialog = m.save && m.dialog ? inside(m.save, m.dialog) : false;
    const closeInDialog = m.closeBtn && m.dialog ? inside(m.closeBtn, m.dialog) : false;
    const stackedVertically = c.mobile && m.save && m.keepOff ? m.save.bottom < m.keepOff.top : null;

    let afterScroll = null;
    if (c.checkScroll) {
      await page.evaluate(() => {
        const scroller = document.querySelector("[data-updates-choice-dialog] .scrollbar-none");
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
      });
      await page.waitForTimeout(100);
      const ms = await measureState(page);
      afterScroll = {
        scrollTop: ms.scroller?.scrollTop,
        closeInDialog: ms.closeBtn && ms.dialog ? inside(ms.closeBtn, ms.dialog) : false,
        closeBtn: ms.closeBtn ? roundRect(ms.closeBtn) : null,
        bandOpacity: ms.bandOpacity,
        keepOffInDialog: ms.keepOff && ms.dialog ? inside(ms.keepOff, ms.dialog) : false,
        saveInDialog: ms.save && ms.dialog ? inside(ms.save, ms.dialog) : false,
      };
      await page.evaluate(() => {
        const scroller = document.querySelector("[data-updates-choice-dialog] .scrollbar-none");
        if (scroller) scroller.scrollTop = 0;
      });
      await page.waitForTimeout(50);
    }

    let errorCheck = null;
    if (c.checkError) {
      await page.getByRole("button", { name: "Save choices" }).click();
      await page.locator('[data-updates-choice-dialog] [role="alert"]').waitFor({ state: "visible", timeout: 5000 });
      await page.waitForTimeout(100);
      const me = await measureState(page);
      errorCheck = {
        scrollTop: me.scroller?.scrollTop,
        alert: me.alert ? roundRect(me.alert) : null,
        alertInDialog: me.alert && me.dialog ? inside(me.alert, me.dialog) : false,
        alertInFooter: me.alert && me.footer ? inside(me.alert, me.footer) : false,
        keepOffInDialog: me.keepOff && me.dialog ? inside(me.keepOff, me.dialog) : false,
        saveInDialog: me.save && me.dialog ? inside(me.save, me.dialog) : false,
        scrollerClientHeight: me.scroller?.clientHeight,
      };
    }

    const ok =
      errors.length === 0 &&
      m.horizontalOverflow <= 0 &&
      keepOffInDialog &&
      saveInDialog &&
      closeInDialog &&
      (stackedVertically === null || stackedVertically === true) &&
      (!afterScroll || (afterScroll.closeInDialog && afterScroll.keepOffInDialog && afterScroll.saveInDialog)) &&
      (!errorCheck ||
        (errorCheck.alertInDialog &&
          errorCheck.alertInFooter &&
          errorCheck.keepOffInDialog &&
          errorCheck.saveInDialog &&
          errorCheck.scrollTop === 0));

    if (!ok) failed = true;
    results.push({
      name: c.name,
      ok,
      viewport: m.viewport,
      dialog: m.dialog ? roundRect(m.dialog) : null,
      footer: m.footer ? roundRect(m.footer) : null,
      scroller: m.scroller
        ? {
            ...m.scroller,
            rect: roundRect(m.scroller.rect),
          }
        : null,
      keepOff: m.keepOff ? roundRect(m.keepOff) : null,
      save: m.save ? roundRect(m.save) : null,
      closeBtn: m.closeBtn ? roundRect(m.closeBtn) : null,
      keepOffInDialog,
      saveInDialog,
      closeInDialog,
      stackedVertically,
      afterScroll,
      errorCheck,
      errors,
    });
    await context.close();
  }
} finally {
  await browser.close();
}

console.log(JSON.stringify(results, null, 2));
if (failed) process.exit(1);
