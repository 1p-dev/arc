/**
 * An Arc app's frame, in a real Chromium, cannot reach what the person's own page holds (attempt 1's review, 21 Nov
 * 2026: the frame tests ran in jsdom only, which proves nothing about a sandbox). The page and the app are served the
 * way the runtime serves them: the app's documents with the headers of `runtime/src/apps/app-csp.ts`, read from that
 * file, in a frame with the sandbox of `ui/src/components/apps/AppFrame.tsx`, read from that file. A probe app inside
 * tries each thing an app must never do and reports what happened:
 *
 * - its origin is opaque ("null"), so it holds no storage and no cookie of the page's;
 * - it cannot read the page's document, storage or address, or open a window;
 * - it has no network of its own: fetch and WebSocket are refused by its policy, and no socket is ever created;
 * - the SDK's ready reaches the page from origin "null", which is what the page's handshake demands.
 *
 * Sockets are counted with `page.on("websocket")`, the browser's own report that a socket was created. Playwright's
 * `page.routeWebSocket` would not do: it replaces `WebSocket` in every frame, so it sees the constructor run before the
 * policy blocks the connection, and counts a socket the browser never made. Two controls keep the count honest, since
 * a count of nothing means something only beside them: the page makes a socket itself and it is counted, and the same
 * probe in a second frame whose policy differs only in allowing sockets (`connect-src`) is counted too.
 *
 * Gateway-agnostic: nothing here needs vite or a gateway. From ui/:
 *
 *   PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test --project=chromium app-frame-opacity.spec.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(path.resolve(here, file), "utf8");

const cspSource = read("../../runtime/src/apps/app-csp.ts");
const documentSandbox = /APP_DOCUMENT_SANDBOX = "([^"]+)"/.exec(cspSource)?.[1];
const directives = [...(/APP_DOCUMENT_DIRECTIVES = \[([\s\S]*?)\]/.exec(cspSource)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const CSP = [documentSandbox, ...directives].join("; ");
const frameSandbox = /APP_FRAME_SANDBOX = "([^"]+)"/.exec(read("../src/components/apps/AppFrame.tsx"))?.[1];

const ORIGIN = "http://arc.test";
const INSTANCE = "app_" + "5".repeat(32);
// The control frame: the same documents and sandbox, with sockets to the probe's address allowed and nothing else changed.
const CONTROL_INSTANCE = "app_" + "6".repeat(32);
const CONTROL_CSP = CSP.replace("connect-src 'none'", "connect-src ws://arc.test");
const PROBE_SOCKET = "ws://arc.test/ws";
const PAGE_SOCKET = "ws://arc.test/page";
const headersFor = (policy: string) => ({ "Content-Security-Policy": policy, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Access-Control-Allow-Origin": "*" });

const HOST = `<!doctype html><html><head><title>Arc</title></head><body>
<iframe id="app" sandbox="${frameSandbox}" referrerpolicy="no-referrer" src="/__files__/${INSTANCE}/"></iframe>
<script>
  localStorage.setItem("device-key", "the-operator-device-key");
  document.cookie = "session=the-operator-session; path=/";
  window.heard = [];
  window.addEventListener("message", (event) => {
    const from = ["app", "control"].find((id) => document.getElementById(id)?.contentWindow === event.source);
    if (from) window.heard.push({ from, origin: event.origin, data: event.data });
  });
  // Control one: the page itself, which no app policy covers, makes a socket, and the count must see it.
  new WebSocket("${PAGE_SOCKET}");
</script></body></html>`;

type Heard = { from: string; origin: string; data: { type?: string; found?: Record<string, { ok: boolean; value?: string; error?: string }> } };

test("an app's frame is opaque, holds nothing of the page's and has no network of its own", async ({ page }) => {
  expect(documentSandbox).toBe("sandbox allow-scripts allow-downloads");
  expect(frameSandbox).toBe("allow-scripts allow-downloads");
  expect(directives).toContain("connect-src 'none'");
  expect(CONTROL_CSP).not.toBe(CSP);

  const errors: string[] = [];
  const fetched: string[] = [];
  const sockets: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("websocket", (socket) => sockets.push(socket.url()));
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/") return route.fulfill({ status: 200, contentType: "text/html", body: HOST });
    if (url.pathname === "/api/secret") {
      fetched.push(url.pathname);
      return route.fulfill({ status: 200, body: "secret" });
    }
    const instance = [INSTANCE, CONTROL_INSTANCE].find((id) => url.pathname.startsWith(`/__files__/${id}/`));
    if (!instance) return route.fulfill({ status: 404, body: "" });
    const name = url.pathname.slice(`/__files__/${instance}/`.length) || "probe.html";
    const body =
      name === "__sdk.js"
        ? read("../../runtime/assets/apps/sdk.js")
        : name === "probe.js"
          ? read("fixtures/app-opacity/probe.js")
          : read("fixtures/app-opacity/probe.html").replace("__INSTANCE__", instance);
    const type = name.endsWith(".js") ? "application/javascript" : "text/html";
    return route.fulfill({ status: 200, body, headers: { ...headersFor(instance === INSTANCE ? CSP : CONTROL_CSP), "Content-Type": `${type}; charset=utf-8` } });
  });

  const heardFrom = (from: string) => page.evaluate((id) => (window as unknown as { heard: Heard[] }).heard.filter((m) => m.from === id), from);
  const finished = (from: string) => async () => (await heardFrom(from)).some((m) => m.data?.type === "probe:found");

  await page.goto(`${ORIGIN}/`);
  await expect.poll(finished("app"), { timeout: 10_000 }).toBe(true);
  const heard = await heardFrom("app");

  // The SDK's ready, as the page's handshake demands it: from origin "null", naming the instance.
  const ready = heard.find((m) => m.data?.type === "player-one-app:ready");
  expect(ready).toEqual({ from: "app", origin: "null", data: { type: "player-one-app:ready", instanceId: INSTANCE } });

  const found = heard.find((m) => m.data?.type === "probe:found")?.data.found ?? {};
  expect(found.origin).toEqual({ ok: true, value: "null" });
  for (const name of ["localStorage", "sessionStorage", "cookie", "indexedDB", "parentDocument", "parentStorage", "topLocation"]) {
    expect([name, found[name]?.ok]).toEqual([name, false]);
  }
  // A sandbox without allow-popups gives no window: window.open answers null.
  expect(found.popup).toEqual({ ok: true, value: "refused" });
  expect(found.fetch?.ok).toBe(false);
  expect(found.socketOpen?.ok).toBe(false);
  expect(found.violations?.value).toContain("connect-src");
  // Nothing the app tried reached the network: no request, and no socket made, bar the page's own (control one).
  expect(fetched).toEqual([]);
  expect(sockets).toEqual([PAGE_SOCKET]);
  expect(errors).toEqual([]);
  await page.screenshot({ path: process.env.APP_SHOTS_DIR ? path.join(process.env.APP_SHOTS_DIR, "app-frame-opacity.png") : test.info().outputPath("app-frame-opacity.png") });

  // Control two: the same probe where the policy allows sockets makes them, and the count sees those, from inside a sandboxed frame.
  await page.evaluate(
    ([instance, sandbox]) => {
      const frame = document.createElement("iframe");
      frame.id = "control";
      frame.setAttribute("sandbox", sandbox);
      frame.setAttribute("referrerpolicy", "no-referrer");
      frame.src = `/__files__/${instance}/`;
      document.body.append(frame);
    },
    [CONTROL_INSTANCE, frameSandbox],
  );
  await expect.poll(finished("control"), { timeout: 10_000 }).toBe(true);
  const control = (await heardFrom("control")).find((m) => m.data?.type === "probe:found")?.data.found ?? {};
  // Its fetch is still refused (only sockets to the probe's address were let through), its sockets are not.
  expect(control.violations?.value).not.toContain(PROBE_SOCKET);
  // The probe tries two sockets, and both are made now that the policy lets them.
  expect(sockets).toEqual([PAGE_SOCKET, PROBE_SOCKET, PROBE_SOCKET]);
  expect(errors).toEqual([]);
});
