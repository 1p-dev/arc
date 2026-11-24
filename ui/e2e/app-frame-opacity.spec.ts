/**
 * An Arc app's frame, in a real Chromium, cannot reach what the person's own page holds (attempt 1's review, 21 Nov
 * 2026: the frame tests ran in jsdom only, which proves nothing about a sandbox). The page and the app are served the
 * way the runtime serves them: the app's documents with the headers of `runtime/src/apps/app-csp.ts`, read from that
 * file, in a frame with the sandbox of `ui/src/components/apps/AppFrame.tsx`, read from that file. A probe app inside
 * tries each thing an app must never do and reports what happened:
 *
 * - its origin is opaque ("null"), so it holds no storage and no cookie of the page's, and every try to read them fails
 *   with a SecurityError (any other error, a mistyped probe included, fails the test);
 * - it cannot read the page's document, storage or address, or open a window, and it cannot navigate the page or, in a
 *   window a tab popped out to, the Arc window that opened it, nor read that window;
 * - it has no network of its own: fetch and WebSocket are refused by its policy, and no socket is ever created;
 * - the SDK's ready reaches the page from origin "null", which is what the page's handshake demands, and so does a
 *   spoofed `player-one-app-window:open`, which `readAppWindowOpen` therefore refuses (with a same-origin control it takes);
 * - the response header (the CSP `sandbox`) and the frame's attribute each keep the frame opaque on their own, so the
 *   claim of `AppFrame.tsx` that either alone is enough is tested, not assumed.
 *
 * The host page here is a small hand-written one, not `AppFrame` and its handshake: a Playwright spec cannot mint a
 * session without a gateway. The real `AppFrame`, the real handshake, the real window and the opens run in
 * `ui/dev-cards/gallery-app-places.shoot.mjs` (24 cases, under the same CSP and sandbox read from the same files).
 *
 * Sockets are counted with `page.on("websocket")`, the browser's own report that a socket was created. Playwright's
 * `page.routeWebSocket` would not do: it replaces `WebSocket` in every frame, so it sees the constructor run before the
 * policy blocks the connection, and counts a socket the browser never made. Two controls keep the count honest, since
 * a count of nothing means something only beside them: the page makes a socket itself and it is counted, and the same
 * probe in a frame whose policy differs only in allowing sockets (`connect-src`) is counted too.
 *
 * Gateway-agnostic: nothing here needs vite or a gateway. From ui/:
 *
 *   PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test --project=chromium app-frame-opacity.spec.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { readAppWindowOpen } from "../src/components/apps/app-open-actions";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(path.resolve(here, file), "utf8");

const cspSource = read("../../runtime/src/apps/app-csp.ts");
const documentSandbox = /APP_DOCUMENT_SANDBOX = "([^"]+)"/.exec(cspSource)?.[1];
const directives = [...(/APP_DOCUMENT_DIRECTIVES = \[([\s\S]*?)\]/.exec(cspSource)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const CSP = [documentSandbox, ...directives].join("; ");
const frameSandbox = /APP_FRAME_SANDBOX = "([^"]+)"/.exec(read("../src/components/apps/AppFrame.tsx"))?.[1] ?? "";

const ORIGIN = "http://arc.test";
const PROBE_SOCKET = "ws://arc.test/ws";
const PAGE_SOCKET = "ws://arc.test/page";
const SECRET_PATHS = ["/api/secret", "/hijacked-top", "/hijacked-opener"];
const headersFor = (policy: string) => ({ "Content-Security-Policy": policy, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Access-Control-Allow-Origin": "*" });

/** The frames the spec raises: the real shape, a control that allows sockets, and each of the two sandboxes alone. */
type FrameSpec = { id: string; instance: string; policy: string; attribute: string | null };
const FRAMES: Record<string, FrameSpec> = {
  app: { id: "app", instance: "app_" + "5".repeat(32), policy: CSP, attribute: frameSandbox },
  // The same documents and sandbox, with sockets to the probe's address allowed and nothing else changed.
  control: { id: "control", instance: "app_" + "6".repeat(32), policy: CSP.replace("connect-src 'none'", "connect-src ws://arc.test"), attribute: frameSandbox },
  // The header alone: the CSP sandbox, and a frame with no sandbox attribute.
  header: { id: "header", instance: "app_" + "7".repeat(32), policy: CSP, attribute: null },
  // The attribute alone: a frame sandboxed by its attribute, and a policy with no sandbox directive.
  attribute: { id: "attribute", instance: "app_" + "8".repeat(32), policy: directives.join("; "), attribute: frameSandbox },
};

const iframeTag = ({ id, instance, attribute }: FrameSpec) =>
  `<iframe id="${id}"${attribute === null ? "" : ` sandbox="${attribute}"`} referrerpolicy="no-referrer" src="/__files__/${instance}/"></iframe>`;

const HOST = (frame: FrameSpec, withSocket: boolean) => `<!doctype html><html><head><title>Arc</title></head><body>
${iframeTag(frame)}
<script>
  localStorage.setItem("device-key", "the-operator-device-key");
  document.cookie = "session=the-operator-session; path=/";
  window.heard = [];
  window.addEventListener("message", (event) => {
    const from = [...document.querySelectorAll("iframe")].find((f) => f.contentWindow === event.source)?.id;
    if (from) window.heard.push({ from, origin: event.origin, data: event.data });
  });
  ${withSocket ? `// Control one: the page itself, which no app policy covers, makes a socket, and the count must see it.\n  new WebSocket("${PAGE_SOCKET}");` : ""}
</script></body></html>`;

type Found = Record<string, { ok: boolean; value?: string; error?: string }>;
type Heard = { from: string; origin: string; data: { type?: string; found?: Found } };

/** A page that serves the hosts and the probe's documents, and records every request and socket the browser makes. */
async function serve(page: Page, hosts: Record<string, string>, options: { popups?: boolean } = {}) {
  const seen = { requested: [] as string[], sockets: [] as string[], errors: [] as string[] };
  page.on("pageerror", (error) => seen.errors.push(String(error)));
  page.on("websocket", (socket) => seen.sockets.push(socket.url()));
  // A window the page opens is another page of the context: only a context route reaches it.
  await (options.popups ? page.context() : page).route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (SECRET_PATHS.includes(url.pathname)) {
      seen.requested.push(url.pathname);
      return route.fulfill({ status: 200, body: "secret" });
    }
    if (hosts[url.pathname]) return route.fulfill({ status: 200, contentType: "text/html", body: hosts[url.pathname] });
    const frame = Object.values(FRAMES).find((f) => url.pathname.startsWith(`/__files__/${f.instance}/`));
    if (!frame) return route.fulfill({ status: 404, body: "" });
    const name = url.pathname.slice(`/__files__/${frame.instance}/`.length) || "probe.html";
    const body =
      name === "__sdk.js"
        ? read("../../runtime/assets/apps/sdk.js")
        : name === "probe.js"
          ? read("fixtures/app-opacity/probe.js")
          : read("fixtures/app-opacity/probe.html").replace("__INSTANCE__", frame.instance);
    const type = name.endsWith(".js") ? "application/javascript" : "text/html";
    return route.fulfill({ status: 200, body, headers: { ...headersFor(frame.policy), "Content-Type": `${type}; charset=utf-8` } });
  });
  return seen;
}

const heardFrom = (page: Page, from: string) => page.evaluate((id) => (window as unknown as { heard: Heard[] }).heard.filter((m) => m.from === id), from);
async function probeOf(page: Page, from: string): Promise<{ heard: Heard[]; found: Found }> {
  await expect
    .poll(async () => (await heardFrom(page, from)).some((m) => m.data?.type === "probe:found"), { timeout: 10_000 })
    .toBe(true);
  const heard = await heardFrom(page, from);
  return { heard, found: heard.find((m) => m.data?.type === "probe:found")?.data.found ?? {} };
}

/** What an opaque frame must find: every way into the page's own things is a SecurityError, exactly. */
function expectOpaque(found: Found, label: string) {
  expect([label, found.origin]).toEqual([label, { ok: true, value: "null" }]);
  for (const name of ["localStorage", "sessionStorage", "cookie", "indexedDB", "parentDocument", "parentStorage", "topLocation"]) {
    expect([label, name, found[name]]).toEqual([label, name, { ok: false, error: "SecurityError" }]);
  }
  // A sandbox without allow-popups gives no window: window.open answers null.
  expect([label, found.popup]).toEqual([label, { ok: true, value: "refused" }]);
}

test("the sandbox's two controls each keep a frame opaque on their own", async ({ page }) => {
  // Not part of the real frame (it has both), so the claim that either alone is enough is shown, not trusted.
  expect(documentSandbox).toBe("sandbox allow-scripts allow-downloads");
  expect(frameSandbox).toBe("allow-scripts allow-downloads");
  expect(FRAMES.attribute.policy).not.toContain("sandbox");
  expect(FRAMES.header.attribute).toBeNull();
  const seen = await serve(page, { "/": HOST(FRAMES.header, false) });
  await page.goto(`${ORIGIN}/`);
  const headerAlone = await probeOf(page, "header");
  expectOpaque(headerAlone.found, "header alone");
  await page.evaluate((html) => {
    document.body.insertAdjacentHTML("beforeend", html);
  }, iframeTag(FRAMES.attribute));
  const attributeAlone = await probeOf(page, "attribute");
  expectOpaque(attributeAlone.found, "attribute alone");
  expect(seen.requested).toEqual([]);
  expect(seen.errors).toEqual([]);
});

test("an app's frame is opaque, holds nothing of the page's and has no network of its own", async ({ page }) => {
  expect(directives).toContain("connect-src 'none'");
  expect(FRAMES.control.policy).not.toBe(CSP);

  const seen = await serve(page, { "/": HOST(FRAMES.app, true) });
  await page.goto(`${ORIGIN}/`);
  const { heard, found } = await probeOf(page, "app");

  // The SDK's ready, as the page's handshake demands it: from origin "null", naming the instance.
  const ready = heard.find((m) => m.data?.type === "player-one-app:ready");
  expect(ready).toEqual({ from: "app", origin: "null", data: { type: "player-one-app:ready", instanceId: FRAMES.app.instance } });

  expectOpaque(found, "the real frame");
  // The app's own attempts at the page: a navigation of the top window is refused (the address never changed, nothing
  // was requested), and with no opener there is nothing of an opener to reach.
  expect(page.url()).toBe(`${ORIGIN}/`);
  expect(found.openerDocument).toEqual({ ok: true, value: "no-opener" });
  // The network: fetch refused by the policy as a TypeError, and a socket that never opens.
  expect(found.fetch).toEqual({ ok: false, value: "refused:TypeError" });
  expect(found.socketOpen?.ok).toBe(false);
  expect(found.violations?.value).toContain("connect-src");
  // The spoofed window-open message reaches the page from origin "null", and the page's reader refuses that origin: the
  // same ask from the page's own origin is the one it takes.
  const spoofed = heard.filter((m) => (m.data as { type?: string }).type === "player-one-app-window:open");
  expect(spoofed.length).toBeGreaterThan(0);
  const ask = (spoofed[0].data as { ask?: unknown }).ask;
  const asEvent = (origin: string) => ({ origin, source: {}, data: { type: "player-one-app-window:open", ask } }) as unknown as MessageEvent;
  expect(spoofed.every((m) => m.origin === "null")).toBe(true);
  expect(readAppWindowOpen(asEvent("null"), ORIGIN)).toBeNull();
  expect(readAppWindowOpen(asEvent(ORIGIN), ORIGIN)).toEqual({ kind: "chat", ref: "agent:main:main" });
  // Nothing the app tried reached the network: no request, and no socket made, bar the page's own (control one). The
  // browser's report of a socket can reach the driver after the probe has finished, so control one is waited for.
  expect(seen.requested).toEqual([]);
  await expect.poll(() => seen.sockets, { timeout: 5000 }).toContain(PAGE_SOCKET);
  expect(seen.sockets).toEqual([PAGE_SOCKET]);
  expect(seen.errors).toEqual([]);
  await page.screenshot({ path: process.env.APP_SHOTS_DIR ? path.join(process.env.APP_SHOTS_DIR, "app-frame-opacity.png") : test.info().outputPath("app-frame-opacity.png") });

  // Control two: the same probe where the policy allows sockets makes them, and the count sees those, from inside a sandboxed frame.
  await page.evaluate((html) => document.body.insertAdjacentHTML("beforeend", html), iframeTag(FRAMES.control));
  const control = (await probeOf(page, "control")).found;
  // Its fetch is still refused (only sockets to the probe's address were let through), its sockets are not.
  expect(control.violations?.value).not.toContain(PROBE_SOCKET);
  // The probe tries two sockets, and both are made now that the policy lets them.
  expect(seen.sockets).toEqual([PAGE_SOCKET, PROBE_SOCKET, PROBE_SOCKET]);
  expect(seen.errors).toEqual([]);
});

test("in a window a tab popped out to, the app cannot read or navigate the Arc window that opened it", async ({ page, context }) => {
  const seen = await serve(page, {
    "/": `<!doctype html><html><head><title>Arc main window</title></head><body><button id="pop" onclick="window.open('/window', '_blank')">pop out</button></body></html>`,
    "/window": HOST(FRAMES.app, false),
  }, { popups: true });
  await page.goto(`${ORIGIN}/`);
  const [popup] = await Promise.all([context.waitForEvent("page"), page.click("#pop")]);
  await popup.waitForLoadState("load");
  expect(await popup.evaluate(() => Boolean(window.opener))).toBe(true);
  const { found } = await probeOf(popup, "app");
  expectOpaque(found, "the popped-out frame");
  // The opener's document is another origin's to an opaque frame, and navigating the opener is not allowed it.
  expect(found.openerDocument).toEqual({ ok: false, error: "SecurityError" });
  await page.waitForTimeout(500);
  expect(page.url()).toBe(`${ORIGIN}/`);
  expect(popup.url()).toBe(`${ORIGIN}/window`);
  expect(seen.requested).toEqual([]);
  expect(seen.errors).toEqual([]);
});
