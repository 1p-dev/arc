import { expect, test, type Page } from "@playwright/test";
import { PHONES, setSafeAreaInsets } from "./phones.mjs";

/**
 * The phone's frame (private-repo/1p/plans/mobile-shell/, section 03, "checks"), over the shell-frame gallery
 * (ui/dev-cards/gallery-shell-frame.tsx: the app's real Layout around stand-in pages), at every phone of the build
 * plan's table with its safe areas set over CDP, installed and as a tab, in light and dark. Chromium is not iOS: this
 * holds the frame's rules, and a look on a real phone holds what iOS draws.
 *
 * Gateway-agnostic: the gallery's gateway is a stand-in. The config's web server serves it (`npm run dev`).
 */

test.use({ isMobile: true, hasTouch: true });

const GALLERY = "/dev-cards/gallery-shell-frame.html";

async function open(page: Page, phone: (typeof PHONES)[number], query: string) {
  await page.setViewportSize({ width: phone.width, height: phone.height });
  await setSafeAreaInsets(page, { top: phone.top, bottom: phone.bottom });
  await page.goto(`${GALLERY}?${query}`, { timeout: 120_000 });
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
}

/** The frame's boxes and what can scroll, read in the page. */
async function measure(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: r.height };
    };
    const bar = document.querySelector('nav[aria-label="Primary navigation"]');
    const labels = bar ? [...bar.querySelectorAll("button > span")].map((span) => span.getBoundingClientRect().bottom) : [];
    const root = document.getElementById("root")!;
    const frame = document.querySelector<HTMLElement>("[data-phone-frame]")!;
    const scrollable = (el: Element) => {
      const style = getComputedStyle(el);
      return /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1;
    };
    return {
      innerHeight: window.innerHeight,
      frame: box("[data-phone-frame]"),
      strip: box("[data-phone-top-strip]"),
      bar: box('nav[aria-label="Primary navigation"]'),
      barRow: box("[data-phone-bar-row]"),
      labelBottom: labels.length ? Math.max(...labels) : null,
      frameScrolls: scrollable(frame) || getComputedStyle(frame).overflowY !== "clip",
      rootScrolls: scrollable(root),
      documentScrolls: (document.scrollingElement?.scrollHeight ?? 0) > window.innerHeight + 1,
    };
  });
}

/** The colours the frame paints: the strip under the clock, the frame's own ground, the page's. */
async function tones(page: Page) {
  return page.evaluate(() => {
    const bg = (selector: string) => {
      const el = document.querySelector(selector);
      return el ? getComputedStyle(el).backgroundColor : null;
    };
    const row = document.querySelector("[data-phone-top-row]");
    const rowStyle = row ? getComputedStyle(row) : null;
    return {
      strip: bg("[data-phone-top-strip]"),
      frame: bg("[data-phone-frame]"),
      page: getComputedStyle(document.body).backgroundColor,
      row: rowStyle
        ? { background: rowStyle.backgroundColor, border: rowStyle.borderBottomWidth, shadow: rowStyle.boxShadow, blur: rowStyle.backdropFilter }
        : null,
    };
  });
}

for (const phone of PHONES) {
  for (const installed of [true, false]) {
    for (const theme of ["light", "dark"] as const) {
      const where = `${phone.label}, ${installed ? "installed" : "a tab"}, ${theme}`;
      const query = `theme=${theme}${installed ? "&app=installed" : ""}`;

      test(`${where}: the bar ends at the screen's foot, 52px and the home indicator's room tall`, async ({ page }) => {
        await open(page, phone, `page=accounts&${query}`);
        const m = await measure(page);
        expect(m.frame!.top, "the frame starts at the screen's top").toBeCloseTo(0, 0);
        expect(m.frame!.bottom, "the frame ends at the screen's foot").toBeCloseTo(m.innerHeight, 0);
        expect(m.bar!.bottom, "the bar's foot is the frame's foot").toBeCloseTo(m.innerHeight, 0);
        expect(m.bar!.height, "the bar is 52px and the home indicator's room").toBeCloseTo(52 + phone.bottom, 0);
        // Under the labels: the home indicator's room and at most 8px of the row.
        expect(m.bar!.bottom - m.labelBottom! - phone.bottom).toBeLessThanOrEqual(8.5);
        expect(m.strip!.height, "the clock's room").toBeCloseTo(phone.top, 0);
      });

      test(`${where}: nothing in the top 120px has a backdrop filter, with the page scrolled under its header`, async ({ page }) => {
        await open(page, phone, `page=accounts&scrolled=1&${query}`);
        const frosted = await page.evaluate(() =>
          [...document.querySelectorAll("body *")]
            .filter((el) => {
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0 || r.top >= 120 || r.bottom <= 0) return false;
              const filter = getComputedStyle(el).backdropFilter;
              return filter && filter !== "none";
            })
            .map((el) => `${el.tagName}.${String(el.className).slice(0, 60)}`),
        );
        expect(frosted).toEqual([]);
      });

      test(`${where}: the frame, #root and the document cannot scroll`, async ({ page }) => {
        await open(page, phone, `page=accounts&scrolled=1&${query}`);
        const m = await measure(page);
        expect(m.frameScrolls).toBe(false);
        expect(m.rootScrolls).toBe(false);
        expect(m.documentScrolls).toBe(false);
      });

      test(`${where}: the top is one colour, the page's, with nothing on the strip or the top row`, async ({ page }) => {
        await open(page, phone, `page=chat&${query}`);
        const t = await tones(page);
        // The strip paints nothing of its own: the frame's ground, the page's colour, and its wash run up behind it.
        expect(t.strip).toBe("rgba(0, 0, 0, 0)");
        expect(t.frame).toBe(t.page);
        expect(t.row).toEqual({ background: "rgba(0, 0, 0, 0)", border: "0px", shadow: "none", blur: "none" });
      });
    }
  }
}

const FRANK = PHONES.find((entry) => entry.name === "iphone-14-pro-max")!;

// Under the default status-bar style (ui/index.html) iOS picks a clock that reads on the page, so in an iPhone's Home
// Screen app the strip under it paints nothing of its own in either theme: the frame's ground, which is the page's.
test("in an iPhone's Home Screen app the strip under the clock is the page's colour in the light theme and the dark", async ({ page }) => {
  for (const theme of ["light", "dark"]) {
    await open(page, FRANK, `page=chat&app=installed&ios=1${theme === "dark" ? "&theme=dark" : ""}`);
    const t = await tones(page);
    expect(t.strip).toBe("rgba(0, 0, 0, 0)");
    expect(t.frame).toBe(t.page);
  }
});

// Frank, 2026-11-16: "the white backing of the tabs should extend edge to edge - under the icons". On a page with tabs
// of its own the top row and the strip are one band in the strip's card, edge to edge, and the clock's room keeps the
// page's colour.
test("on a page with tabs the top row and the strip of tabs are one edge-to-edge band, light and dark", async ({ page }) => {
  for (const theme of ["light", "dark"]) {
    await open(page, FRANK, `page=accounts&app=installed${theme === "dark" ? "&theme=dark" : ""}`);
    const band = await page.evaluate(() => {
      const row = document.querySelector("[data-phone-top-row]")!;
      const header = document.querySelector("[data-page-shell-sticky-header]")!;
      const painted = [header, ...header.querySelectorAll("*")].find(
        (el) => getComputedStyle(el).backgroundColor !== "rgba(0, 0, 0, 0)",
      )!;
      const strip = painted.getBoundingClientRect();
      return {
        row: getComputedStyle(row).backgroundColor,
        strip: getComputedStyle(painted).backgroundColor,
        left: strip.left,
        right: strip.right,
        width: window.innerWidth,
        gap: strip.top - row.getBoundingClientRect().bottom,
        clock: getComputedStyle(document.querySelector("[data-phone-top-strip]")!).backgroundColor,
      };
    });
    expect(band.row, theme).toBe(band.strip);
    expect(band.left, theme).toBeCloseTo(0, 0);
    expect(band.right, theme).toBeCloseTo(band.width, 0);
    expect(band.gap, theme).toBeCloseTo(0, 0);
    expect(band.clock, theme).toBe("rgba(0, 0, 0, 0)");
  }
});

// Frank, 2026-11-16, from his iPhone: "the page background needs to go up to the header too - not just a white block -
// it looks like a cutoff line". Under the default status-bar style iOS paints the clock's strip flat in theme-color, so
// theme-color is the colour at the frame's top edge, and the wash fades in below it rather than starting at full tint.
test("theme-color is the colour at the page's top edge, with the wash fading in under it, light and dark", async ({ page }) => {
  for (const theme of ["light", "dark"]) {
    for (const name of ["new", "accounts"]) {
      await open(page, FRANK, `page=${name}&app=installed${theme === "dark" ? "&theme=dark" : ""}`);
      // Painted on the next frame after a band comes or goes (repaintThemeColour).
      await page.waitForTimeout(100);
      const edge = await page.evaluate(() => {
        const frame = document.querySelector<HTMLElement>("[data-phone-frame]")!;
        const row = getComputedStyle(document.querySelector("[data-phone-top-row]")!).backgroundColor;
        return {
          meta: [...document.querySelectorAll('meta[name="theme-color"]')].map((meta) => meta.getAttribute("content")),
          top: row === "rgba(0, 0, 0, 0)" ? getComputedStyle(frame).backgroundColor : row,
          wash: getComputedStyle(frame).backgroundImage,
        };
      });
      const where = `${theme} ${name}`;
      expect(edge.meta, where).toEqual([edge.top, edge.top]);
      // The fade is the frame's first layer, over the two washes, opaque at the top edge.
      expect(edge.wash.startsWith("linear-gradient("), where).toBe(true);
      expect((edge.wash.match(/radial-gradient\(/g) ?? []).length, where).toBe(2);
    }
  }
});

test("the keyboard closes the bar's row and the home indicator's room, so the composer sits on the frame's foot", async ({ page }) => {
  await open(page, FRANK, "page=chat&app=installed");
  await page.getByPlaceholder("Write to Mai...").focus();
  await expect(page.locator("[data-phone-frame]")).toHaveAttribute("data-keyboard", "open");
  await expect(page.locator("[data-phone-bar-row]")).toHaveAttribute("data-collapsed", "");
  // The row closes over 300ms.
  await page.waitForTimeout(500);
  const m = await page.evaluate(() => {
    const main = document.getElementById("main-content")!.getBoundingClientRect();
    const composer = document.querySelector(".composer-root")!.getBoundingClientRect();
    const row = document.querySelector("[data-phone-bar-row]")!.getBoundingClientRect();
    return { main: main.bottom, composer: composer.bottom, row: row.height, innerHeight: window.innerHeight };
  });
  expect(m.row).toBeCloseTo(0, 0);
  expect(m.main).toBeCloseTo(m.innerHeight, 0);
  expect(m.innerHeight - m.composer).toBeLessThanOrEqual(16);
});

test("with html forced 59px short, the frame still reaches the screen's foot", async ({ page }) => {
  await open(page, FRANK, "page=accounts&app=installed");
  await page.evaluate(() => {
    document.documentElement.style.setProperty("height", "calc(100% - 59px)", "important");
    document.body.style.setProperty("height", "calc(100% - 59px)", "important");
  });
  const m = await measure(page);
  expect(m.frame!.bottom).toBeCloseTo(m.innerHeight, 0);
  expect(m.bar!.bottom).toBeCloseTo(m.innerHeight, 0);
});

test("the page's edges are published for what floats over it: the toasts stand under the top row", async ({ page }) => {
  await open(page, FRANK, "page=chat&app=installed");
  const edges = await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.position = "fixed";
    probe.style.top = "var(--phone-frame-head)";
    probe.style.bottom = "var(--phone-frame-foot)";
    document.body.appendChild(probe);
    const r = probe.getBoundingClientRect();
    probe.remove();
    const page = document.querySelector("[data-phone-page]")!.getBoundingClientRect();
    return { head: r.top, foot: r.bottom, pageTop: page.top, pageBottom: page.bottom };
  });
  expect(edges.head).toBeCloseTo(edges.pageTop, 0);
  expect(edges.foot).toBeCloseTo(edges.pageBottom, 0);
  expect(edges.head).toBeCloseTo(FRANK.top + 44, 0);
});

/*
 * An iPhone's Home Screen app under either status-bar style its icon was added with (Frank, 2026-11-16: an icon added
 * under the old `black-translucent` showed a band under the bar until it was removed and added again). iOS reads the
 * style once, at Add to Home Screen, so both kinds of copy are about, and the frame sizes itself from the screen for
 * both (src/mobile/frame-height.ts). Chromium stands in for iOS: the page is given Frank's screen, `navigator.standalone`
 * (`ios=1`), the web view's size (the viewport) and the insets (CDP). WebKit, which the brief asked for, cannot start on
 * the runners: the browser image lacks its system libraries (gstreamer, GTK 4 and about forty more; 2026-11-16).
 */
const CLOCK = FRANK.top;
const SCREEN = { width: FRANK.width, height: FRANK.height };
const HINT = "Re-add Player One to your Home Screen to get the latest look";

async function openIphoneApp(page: Page, { webView, top, query = "page=accounts" }: { webView: number; top: number; query?: string }) {
  await page.addInitScript((screen) => {
    Object.defineProperty(window.screen, "width", { get: () => screen.width, configurable: true });
    Object.defineProperty(window.screen, "height", { get: () => screen.height, configurable: true });
  }, SCREEN);
  await page.setViewportSize({ width: SCREEN.width, height: webView });
  await setSafeAreaInsets(page, { top, bottom: FRANK.bottom });
  await page.goto(`${GALLERY}?${query}&app=installed&ios=1`, { timeout: 120_000 });
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
}

/** The frame's rows in the page's own coordinates, and what the frame's height came from. */
async function frameRows(page: Page) {
  const m = await measure(page);
  const extra = await page.evaluate(() => ({
    from: document.documentElement.getAttribute("data-phone-frame-height"),
    rowTop: document.querySelector("[data-phone-top-row]")!.getBoundingClientRect().top,
  }));
  return { ...m, ...extra };
}

test("an icon added under default: the page starts below the clock's band and the bar ends at its foot", async ({ page }) => {
  // iOS draws the clock's band itself and the web view starts under it: the screen less the band, no top inset.
  await openIphoneApp(page, { webView: SCREEN.height - CLOCK, top: 0 });
  const m = await frameRows(page);
  expect(m.from).toBe("viewport");
  expect(m.frame!.top).toBeCloseTo(0, 0);
  expect(m.frame!.bottom, "the frame ends at the web view's foot, the screen's").toBeCloseTo(SCREEN.height - CLOCK, 0);
  expect(m.bar!.bottom).toBeCloseTo(SCREEN.height - CLOCK, 0);
  expect(m.strip!.height, "no room of its own: the band above is iOS's").toBeCloseTo(0, 0);
});

test("an icon added under black-translucent: the page is drawn under the clock and the bar ends at the screen's foot", async ({ page }) => {
  await openIphoneApp(page, { webView: SCREEN.height, top: CLOCK });
  const m = await frameRows(page);
  expect(m.from).toBe("screen");
  expect(m.frame!.bottom).toBeCloseTo(SCREEN.height, 0);
  expect(m.bar!.bottom).toBeCloseTo(SCREEN.height, 0);
  expect(m.bar!.height).toBeCloseTo(52 + FRANK.bottom, 0);
  expect(m.strip!.height, "the clock's room").toBeCloseTo(CLOCK, 0);
  expect(m.rowTop, "nothing of the top row under the clock").toBeGreaterThanOrEqual(CLOCK - 0.5);
});

test("an icon added under black-translucent whose viewport reads short by the clock's room: no band under the bar", async ({ page }) => {
  // The band of Frank's screenshot: the page drawn from the screen's top, every viewport measure 59px short of the
  // screen (innerHeight, 100dvh), so a frame of 100dvh stopped 59px above the screen's foot.
  await openIphoneApp(page, { webView: SCREEN.height - CLOCK, top: CLOCK });
  const m = await frameRows(page);
  expect(m.from).toBe("screen");
  expect(m.frame!.bottom, "the frame reaches the screen's foot, past the short viewport").toBeCloseTo(SCREEN.height, 0);
  expect(m.bar!.bottom).toBeCloseTo(SCREEN.height, 0);
  expect(m.bar!.bottom - m.labelBottom! - FRANK.bottom).toBeLessThanOrEqual(8.5);
  expect(m.strip!.height).toBeCloseTo(CLOCK, 0);
  expect(m.rowTop).toBeGreaterThanOrEqual(CLOCK - 0.5);
});

test("an icon added under black-translucent whose 100dvh alone reads short: the measure outranks the stylesheet", async ({ page }) => {
  // 100dvh short of an innerHeight that reaches the foot (seen on iOS 26: "100dvh no longer covers the full screen").
  await page.addInitScript((clock) => {
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = `html:root { --phone-frame-height: calc(100dvh - ${clock}px); }`;
      document.head.appendChild(style);
    });
  }, CLOCK);
  await openIphoneApp(page, { webView: SCREEN.height, top: CLOCK });
  const m = await frameRows(page);
  expect(m.frame!.bottom).toBeCloseTo(SCREEN.height, 0);
  expect(m.bar!.bottom).toBeCloseTo(SCREEN.height, 0);
});

test("the frame is measured again when the keyboard goes", async ({ page }) => {
  // Loaded below the clock (default), then the phone reports the clock's room, as an old copy's does once its viewport
  // settles: nothing fires a resize, so only the read after the keyboard goes can find it.
  await openIphoneApp(page, { webView: SCREEN.height - CLOCK, top: 0, query: "page=chat" });
  expect((await frameRows(page)).frame!.bottom).toBeCloseTo(SCREEN.height - CLOCK, 0);
  await setSafeAreaInsets(page, { top: CLOCK, bottom: FRANK.bottom });
  await page.getByPlaceholder("Write to Mai...").focus();
  await page.getByPlaceholder("Write to Mai...").blur();
  await page.waitForTimeout(800);
  const m = await frameRows(page);
  expect(m.from).toBe("screen");
  expect(m.frame!.bottom).toBeCloseTo(SCREEN.height, 0);
  expect(m.bar!.bottom).toBeCloseTo(SCREEN.height, 0);
});

test("the Menu reaches the screen's foot in an old copy whose viewport reads short, as the frame does", async ({ page }) => {
  // Overlays open in the frame's box on a phone, so the Menu is the frame's height (h-full), never 100dvh.
  await openIphoneApp(page, { webView: SCREEN.height - CLOCK, top: CLOCK });
  await page.getByRole("button", { name: "Menu" }).click();
  const menu = page.locator("[data-mobile-navigation-drawer]");
  await expect(menu).toBeVisible();
  await page.waitForTimeout(600);
  const box = await menu.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, padTop: Number.parseFloat(getComputedStyle(el).paddingTop) };
  });
  expect(box.top, "from the screen's top").toBeCloseTo(0, 0);
  expect(box.padTop, "keeping the clock's room above its title row").toBeCloseTo(CLOCK, 0);
  expect(box.bottom, "to the screen's foot").toBeCloseTo(SCREEN.height, 0);
});

test("an icon added under the old style asks once to be added again, and a dismissal is kept on the device", async ({ page }) => {
  await openIphoneApp(page, { webView: SCREEN.height, top: CLOCK });
  const hint = page.getByText(HINT);
  await expect(hint).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "OK" }).click();
  await expect(hint).toBeHidden();
  await page.reload();
  await page.waitForSelector("body[data-gallery-ready]", { timeout: 60_000 });
  await page.waitForTimeout(2500);
  await expect(page.getByText(HINT)).toHaveCount(0);
});

test("an icon added under default never asks", async ({ page }) => {
  await openIphoneApp(page, { webView: SCREEN.height - CLOCK, top: 0 });
  await page.waitForTimeout(2500);
  await expect(page.getByText(HINT)).toHaveCount(0);
});

/*
 * A voice call's panel (Frank, 2026-11-16, from a call: "put the background into them, but leave the space free"): the
 * page and the panel's ground run to the screen's foot under the home indicator, and the orb and its buttons stand
 * clear of the home indicator's room.
 */
// The panel's own box is its controls' (the orb and its buttons), so it ends above the home indicator's room: 806 on a
// 390 by 844 iPhone 14 (roll 72). Its ground is the page's, which runs on to the screen's foot, and nothing between the
// orb and the frame clips its glow short of it.
for (const phone of [FRANK, ...PHONES.filter((entry) => entry.name === "iphone-14" || entry.name === "iphone-se")]) {
  test(`${phone.label}: a voice call's ground reaches the screen's foot and its controls stand clear of the home indicator`, async ({ page }) => {
    await open(page, phone, "page=chat&voice=1&app=installed");
    const orb = page.locator("[data-voice-call-panel] [role='button']").first();
    await expect(orb).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("[data-phone-bar-row]")).toHaveAttribute("data-collapsed", "");
    await page.waitForTimeout(500);
    const m = await page.evaluate(() => {
      const box = (el: Element | null) => (el ? el.getBoundingClientRect() : null);
      const controls = [...document.querySelectorAll("[data-voice-call-panel] [role='button'], [data-voice-call-panel] button")]
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0);
      return {
        innerHeight: window.innerHeight,
        innerWidth: window.innerWidth,
        row: box(document.querySelector("[data-phone-bar-row]"))!.height,
        page: box(document.querySelector("[data-phone-page]"))!.bottom,
        panel: box(document.querySelector("[data-voice-call-panel]"))!,
        controlsBottom: Math.max(...controls.map((r) => r.bottom)),
        // What is drawn under the home indicator: the topmost thing at the screen's foot, and whether it is the page's.
        underHomeIndicator: (() => {
          const top = document.elementsFromPoint(window.innerWidth / 2, window.innerHeight - 2)[0];
          return { inPage: !!top?.closest("[data-phone-page]"), inBarRow: !!top?.closest("[data-phone-bar-row]") };
        })(),
        // The lowest edge that clips the orb on its way up to the frame: the screen's foot, or the orb's glow is cut.
        orbClippedAt: (() => {
          const orbBox = document.querySelector("[data-voice-call-panel] [role='button']");
          let lowest = Number.POSITIVE_INFINITY;
          for (let el = orbBox?.parentElement ?? null; el && !el.hasAttribute("data-phone-frame"); el = el.parentElement) {
            const style = getComputedStyle(el);
            if (style.overflowY !== "visible" || style.overflowX !== "visible") lowest = Math.min(lowest, el.getBoundingClientRect().bottom);
          }
          return lowest;
        })(),
      };
    });
    expect(m.row, "the bar's row gives up the home indicator's room").toBeCloseTo(0, 0);
    expect(m.page, "the page, and the panel's ground in it, reach the screen's foot").toBeCloseTo(m.innerHeight, 0);
    expect(m.panel.left).toBeCloseTo(0, 0);
    expect(m.panel.right).toBeCloseTo(m.innerWidth, 0);
    expect(m.controlsBottom, "the controls stand above the home indicator's room").toBeLessThanOrEqual(m.innerHeight - phone.bottom);
    expect(m.panel.bottom, "the panel's own box is its controls'").toBeCloseTo(m.innerHeight - phone.bottom - 4, 0);
    expect(m.underHomeIndicator, "the page's ground is what is drawn under the home indicator").toEqual({ inPage: true, inBarRow: false });
    expect(m.orbClippedAt, "nothing cuts the orb's glow short of the screen's foot").toBeGreaterThanOrEqual(m.innerHeight - 0.5);
  });
}
