/**
 * Live arc's scroll bars in a real Chromium: the app's own files and Arc's own `/html-preview-scrollbar.js`, in a frame
 * with the sandbox of `AppFrame.tsx` and the headers of `runtime/src/apps/app-csp.ts` (both read from those files), over
 * the invented arc of `dev-cards/arc-live-sample.js`. Bars that take room are on (`--hide-scrollbars` off), and the
 * case with the script blocked proves the browser's bar would show, so "it is gone" says something.
 *
 * Needs no vite and no gateway. From ui/:
 *
 *   PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test --project=chromium live-arc-scrollbar.spec.ts
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Frame, type Locator, type Page } from "@playwright/test";
import { expectThumbAt, wheelTo } from "./scrollbar-thumb";

test.use({
  launchOptions: { args: ["--disable-features=OverlayScrollbar"], ignoreDefaultArgs: ["--hide-scrollbars"] },
});

const here = path.dirname(fileURLToPath(import.meta.url));
const file = (rel: string) => path.resolve(here, rel);
const cspSource = readFileSync(file("../../runtime/src/apps/app-csp.ts"), "utf8");
const documentSandbox = /APP_DOCUMENT_SANDBOX = "([^"]+)"/.exec(cspSource)?.[1];
const directives = [
  ...(/APP_DOCUMENT_DIRECTIVES = \[([\s\S]*?)\]/.exec(cspSource)?.[1] ?? "").matchAll(/"([^"]+)"/g),
].map((m) => m[1]);
const CSP = [documentSandbox, ...directives].join("; ");
const frameSandbox = /APP_FRAME_SANDBOX = "([^"]+)"/.exec(
  readFileSync(file("../src/components/apps/AppFrame.tsx"), "utf8"),
)?.[1];

const ORIGIN = "http://arc.test";
const APP = "/__files__/app_55555555555555555555555555555555/";
const SCRIPT = "/html-preview-scrollbar.js";
const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
};
const CHAT = encodeURIComponent("agent:main:main");

type View = { width: number; height: number; theme: "light" | "dark"; tab: string; blocked?: boolean };

/** The invented arc and its connection, as `arc-live-sample.js` makes them, kept on the app's window for the tests. */
type Gateway = {
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  emit: (event: string, payload: unknown) => void;
  open?: () => void;
  openChat?: () => void;
  setView?: () => void;
};
type Arc = { tree: { sessions: Array<{ label: string | null }> } };
type AppWindow = {
  __arcLiveSample: (now: number, opts: { many: number }) => Arc;
  __arcLiveFakeSdk: (arc: Arc) => Gateway;
  testArc: Arc;
  testGateway: Gateway;
  PlayerOne: { connect: () => Promise<Gateway> };
};

/** Live arc in its frame. `blocked` fails the scrollbar script, as a build without it would. */
async function open(page: Page, { width, height, theme, tab, blocked }: View) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (/Content Security Policy/.test(message.text())) errors.push(message.text());
  });
  await page.setViewportSize({ width, height });
  await page.route(`${ORIGIN}/**`, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/") {
      const body = `<!doctype html><body style="margin:0"><iframe sandbox="${frameSandbox}" src="${APP}index.html?chat=${CHAT}&tab=${tab}" style="display:block;border:0;width:100vw;height:100vh"></iframe>`;
      return route.fulfill({ contentType: "text/html", body });
    }
    if (pathname === SCRIPT && blocked) return route.abort("failed");
    const name = path.basename(pathname);
    const from =
      pathname === SCRIPT
        ? file(`../public${SCRIPT}`)
        : pathname.startsWith(`${APP}__ui/`)
          ? file(`../../runtime/assets/apps/${name}`)
          : pathname.startsWith(APP)
            ? file(`../../runtime/assets/apps/arc-live/${name}`)
            : "";
    if (!from || !existsSync(from)) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({
      body: readFileSync(from),
      headers: {
        "Content-Type": TYPES[path.extname(from)] ?? "text/plain",
        "Content-Security-Policy": CSP,
        "Access-Control-Allow-Origin": "*",
      },
    });
  });
  await page.addInitScript({ path: file("../dev-cards/arc-live-sample.js") });
  await page.addInitScript((mode) => {
    document.documentElement?.setAttribute("data-theme", mode);
    document.addEventListener("DOMContentLoaded", () => document.documentElement.setAttribute("data-theme", mode));
    const w = window as unknown as AppWindow;
    w.testArc = w.__arcLiveSample(Date.now(), { many: 60 });
    w.testGateway = w.__arcLiveFakeSdk(w.testArc);
    // Decisions filed in eight places, so the row of them is wider than a phone.
    const items = Array.from({ length: 8 }, (_, i) => ({
      id: `D-${i}`,
      kind: "decision",
      title: `Decision ${i + 1}`,
      status: "decided",
      open: false,
      owner: "Alex",
      division: "",
      date: "2026-11-20",
      summary: "",
      file: `${i}.md`,
      url: "",
      replaces: [],
      replacedBy: [],
      source: { repo: `example-org/records-${i}`, name: `Records ${i + 1}` },
    }));
    const totals = Object.fromEntries(items.map((item) => [item.source.repo, 1]));
    const read = w.testGateway.request;
    w.testGateway.request = (method: string, params: Record<string, unknown>) => {
      if (method !== "arc.records.list") return read(method, params);
      const found = params.kind === "decision" && params.open !== true ? items : [];
      return Promise.resolve({
        ok: true,
        payload: { ok: true, items: found, total: found.length, totals: found.length ? totals : {}, truncated: false },
      });
    };
    w.testGateway.open = w.testGateway.openChat = w.testGateway.setView = () => {};
    w.PlayerOne = { connect: () => Promise.resolve(w.testGateway) };
  }, theme);
  await page.goto(`${ORIGIN}/`);
  const frame = (await (await page.waitForSelector("iframe")).contentFrame()) as Frame;
  await frame.waitForSelector(".lane", { state: "attached" });
  await expect
    .poll(() => frame.evaluate(() => document.documentElement.getAttribute("data-arc-overlay-scrollbar")))
    .toBe(blocked ? null : "1");
  return { frame, errors };
}

const pageTrack = (frame: Frame) => frame.locator('html > [data-arc-overlay-scrollbar-track="y"]');
const scrollY = (frame: Frame) => frame.evaluate(() => window.scrollY);
const top = (box: Locator) => box.evaluate((el) => el.scrollTop);
/** The room the browser's own bar takes in a box. */
const barRoom = (box: Locator) => box.evaluate((el) => (el as HTMLElement).offsetWidth - el.clientWidth);

/** Drags the middle of a track's thumb by this much, or as far as the window goes. */
async function drag(page: Page, track: Locator, dx: number, dy: number) {
  const thumb = await track.locator("[data-arc-overlay-scrollbar-thumb]").boundingBox();
  if (!thumb) throw new Error("no thumb to drag");
  const [x, y] = [thumb.x + thumb.width / 2, thumb.y + thumb.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  await page.mouse.move(Math.min(x + dx, width - 2), Math.min(y + dy, height - 2), { steps: 5 });
  await page.mouse.up();
}

/** Opens the detail of the division with sixty more chats than it can show. */
async function openCrowdedDetail(frame: Frame) {
  const card = frame
    .locator("#panel-organization .og-div", { has: frame.locator(".og-name", { hasText: /^UI$/ }) })
    .first();
  await card.locator(".og-fig-press:not([hidden])").first().click();
  const box = frame.locator(".org-panel > .org-scroll");
  await expect(box).toBeVisible();
  return box;
}

for (const width of [1280, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`the page scrolls with the chat's bar at ${width}, ${theme}`, async ({ page }, info) => {
      const { frame, errors } = await open(page, { width, height: 420, theme, tab: "activity" });
      const track = pageTrack(frame);
      expect(
        await frame.evaluate(() => [
          window.innerWidth - document.documentElement.clientWidth,
          document.documentElement.scrollHeight > window.innerHeight,
        ]),
      ).toEqual([0, true]);
      await expect(track).toHaveCSS("opacity", "0");

      await page.mouse.move(width / 2, 300);
      await page.mouse.wheel(0, 120);
      await expect(track).toHaveCSS("opacity", "1");
      const color = await track.locator("div").evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(color).toBe(theme === "dark" ? "rgba(168, 167, 163, 0.65)" : "rgba(99, 98, 95, 0.65)");
      await page.screenshot({ path: info.outputPath(`live-arc-${width}-${theme}.png`) });
      const wheeled = await scrollY(frame);
      expect(wheeled).toBeGreaterThan(0);

      await drag(page, track, 0, 40);
      expect(await scrollY(frame)).toBeGreaterThan(wheeled);
      await page.mouse.move(width / 2, 300);
      await expect(track).toHaveCSS("opacity", "0", { timeout: 5_000 });

      await frame.locator('[role="tab"][aria-selected="true"]').focus();
      await page.keyboard.press("PageUp");
      await page.keyboard.press("PageUp");
      await expect.poll(() => scrollY(frame)).toBe(0);
      await page.keyboard.press("PageDown");
      await expect.poll(() => scrollY(frame)).toBeGreaterThan(0);
      expect(errors).toEqual([]);
    });
  }

  test(`a division's detail scrolls to its end with the chat's bar, and keeps its place on a refresh, at ${width}`, async ({
    page,
  }, info) => {
    const { frame } = await open(page, { width, height: 700, theme: "dark", tab: "organization" });
    const box = await openCrowdedDetail(frame);
    const track = frame.locator(".org-panel > [data-arc-overlay-scrollbar-track]");
    expect(await barRoom(box)).toBe(0);
    // Bringing the card into view may have scrolled the page: its own bar goes first.
    await expect(pageTrack(frame)).toHaveCSS("opacity", "0");
    // Moving onto it can scroll the page a little more, so the page's bar goes again before the wheel.
    await box.hover();
    await expect(pageTrack(frame)).toHaveAttribute("data-visible", "0");
    const pageAt = await scrollY(frame);
    await page.mouse.wheel(0, 200);
    await expect(track).toHaveCSS("opacity", "1");
    expect(await pageTrack(frame).getAttribute("data-visible")).toBe("0");
    expect(await scrollY(frame)).toBe(pageAt);
    await page.screenshot({ path: info.outputPath(`live-arc-detail-${width}.png`) });
    await expect.poll(() => top(box)).toBe(200);

    // Off the list, which holds what arrives while the pointer is on it.
    await page.mouse.move(5, 5);
    await frame.evaluate(() => {
      const { testArc, testGateway } = window as unknown as AppWindow;
      const helper = testArc.tree.sessions.find((session) => session.label === "Design helper 1");
      if (helper) helper.label = "Renamed helper";
      testGateway.emit("arc.changed", {
        what: "journal",
        rootKey: "agent:main:main",
        sessionKey: "agent:main:ui",
        divisionIds: [],
        entry: {},
      });
    });
    await expect(box.getByText("Renamed helper")).toBeAttached();
    expect(await top(box)).toBe(200);

    await box.hover();
    await page.mouse.wheel(0, 40);
    await expect(track).toHaveCSS("opacity", "1");
    await drag(page, track, 0, 1_000);
    expect(
      await box.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop)),
    ).toBeLessThanOrEqual(1);
    await expect(box.locator(".org-row").last()).toBeInViewport();
  });
}

test("the page's thumb moves with the page", async ({ page }) => {
  const { frame } = await open(page, { width: 1280, height: 420, theme: "light", tab: "activity" });
  await page.mouse.move(640, 300);
  for (const part of [0.5, 1]) {
    await wheelTo(page, frame, "y", part);
    await expectThumbAt(frame, "y", part);
  }
});

test("the search results scroll with the chat's bar", async ({ page }) => {
  const { frame } = await open(page, { width: 1280, height: 700, theme: "light", tab: "organization" });
  await frame.locator(".org-search").fill("a");
  const box = frame.locator(".org-results > .org-scroll");
  await expect(box).toBeVisible();
  // The list holds what it found while the person types: its pill shows it.
  await box.locator(".held-pill").click();
  await expect(box.locator(".org-row").first()).toBeVisible();
  expect(await barRoom(box)).toBe(0);
  await box.hover();
  await page.mouse.wheel(0, 200);
  await expect(frame.locator(".org-results > [data-arc-overlay-scrollbar-track]")).toHaveCSS("opacity", "1");
  await expect.poll(() => top(box)).toBeGreaterThan(0);
});

for (const { name, tab, width } of [
  { name: "Arc pages", tab: "organization", width: 260 },
  { name: "Decisions by where they are filed", tab: "decisions", width: 390 },
]) {
  test(`a tab row too narrow for its tabs scrolls sideways, by wheel and by its bar: ${name}`, async ({ page }) => {
    const { frame } = await open(page, { width, height: 700, theme: "light", tab });
    const row = frame.getByRole("tablist", { name });
    const track = frame.locator(".tabs-frame", { has: row }).locator("> [data-arc-overlay-scrollbar-track]");
    const left = () => row.evaluate((el) => el.scrollLeft);
    await row.hover();
    await page.mouse.wheel(30, 0);
    await expect.poll(left).toBe(30);
    await expect(track).toHaveCSS("opacity", "1");
    await drag(page, track, 60, 0);
    expect(await left()).toBeGreaterThan(30);
  });
}

test("with the script blocked the browser's bars stay, and everything still scrolls", async ({ page }) => {
  const { frame } = await open(page, { width: 1280, height: 420, theme: "light", tab: "organization", blocked: true });
  expect(await frame.evaluate(() => window.innerWidth - document.documentElement.clientWidth)).toBeGreaterThan(0);
  const box = await openCrowdedDetail(frame);
  expect(await barRoom(box)).toBeGreaterThan(0);
  await box.hover();
  await page.mouse.wheel(0, 200);
  await expect.poll(() => top(box)).toBeGreaterThan(0);
});
