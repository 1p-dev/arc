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

// iOS writes a white clock under the black-translucent style (ui/index.html), so in a Home Screen app the strip under
// it is the warm near-black in the light theme, one solid colour still; the page's own in the dark theme.
test("under a white clock the strip is one solid dark colour in the light theme, and the page's in the dark", async ({ page }) => {
  await open(page, FRANK, "page=chat&app=installed&ios=1");
  const light = await tones(page);
  expect(light.strip).not.toBe("rgba(0, 0, 0, 0)");
  expect(light.strip).toBe(await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.backgroundColor = "hsl(var(--primary))";
    document.body.appendChild(probe);
    const colour = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return colour;
  }));
  await open(page, FRANK, "page=chat&app=installed&ios=1&theme=dark");
  const dark = await tones(page);
  expect(dark.strip).toBe("rgba(0, 0, 0, 0)");
  expect(dark.frame).toBe(dark.page);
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
  expect(edges.head).toBeCloseTo(FRANK.top + 52, 0);
});
