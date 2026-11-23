/**
 * An Arc app's frame, in a real Chromium, cannot reach what the person's own page holds (attempt 1's review, 21 Nov
 * 2026: the frame tests ran in jsdom only, which proves nothing about a sandbox). The page and the app are served the
 * way the runtime serves them: the app's documents with the headers of `runtime/src/apps/app-csp.ts`, read from that
 * file, in a frame with the sandbox of `ui/src/components/apps/AppFrame.tsx`, read from that file. A probe app inside
 * tries each thing an app must never do and reports what happened:
 *
 * - its origin is opaque ("null"), so it holds no storage and no cookie of the page's;
 * - it cannot read the page's document, storage or address, or open a window;
 * - it has no network of its own: fetch and WebSocket are refused by its policy, and the gateway's socket never opens;
 * - the SDK's ready reaches the page from origin "null", which is what the page's handshake demands.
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
const APP_HEADERS = { "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Access-Control-Allow-Origin": "*" };

const HOST = `<!doctype html><html><head><title>Arc</title></head><body>
<iframe id="app" sandbox="${frameSandbox}" referrerpolicy="no-referrer" src="/__files__/${INSTANCE}/"></iframe>
<script>
  localStorage.setItem("device-key", "the-operator-device-key");
  document.cookie = "session=the-operator-session; path=/";
  window.heard = [];
  window.addEventListener("message", (event) => {
    if (event.source !== document.getElementById("app").contentWindow) return;
    window.heard.push({ origin: event.origin, data: event.data });
  });
</script></body></html>`;

test("an app's frame is opaque, holds nothing of the page's and has no network of its own", async ({ page }) => {
  expect(documentSandbox).toBe("sandbox allow-scripts allow-downloads");
  expect(frameSandbox).toBe("allow-scripts allow-downloads");
  expect(directives).toContain("connect-src 'none'");

  const errors: string[] = [];
  const reached: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.routeWebSocket(/arc\.test\/ws/, (ws) => {
    reached.push("socket");
    ws.close();
  });
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/") return route.fulfill({ status: 200, contentType: "text/html", body: HOST });
    if (url.pathname === "/api/secret") {
      reached.push("fetch");
      return route.fulfill({ status: 200, body: "secret" });
    }
    const prefix = `/__files__/${INSTANCE}/`;
    if (!url.pathname.startsWith(prefix)) return route.fulfill({ status: 404, body: "" });
    const name = url.pathname.slice(prefix.length) || "probe.html";
    const body =
      name === "__sdk.js"
        ? read("../../runtime/assets/apps/sdk.js")
        : name === "probe.js"
          ? read("fixtures/app-opacity/probe.js")
          : read("fixtures/app-opacity/probe.html").replace("__INSTANCE__", INSTANCE);
    const type = name.endsWith(".js") ? "application/javascript" : "text/html";
    return route.fulfill({ status: 200, body, headers: { ...APP_HEADERS, "Content-Type": `${type}; charset=utf-8` } });
  });

  await page.goto(`${ORIGIN}/`);
  await expect.poll(() => page.evaluate(() => (window as unknown as { heard: { data: { type?: string } }[] }).heard.some((m) => m.data?.type === "probe:found")), { timeout: 10_000 }).toBe(true);
  const heard = await page.evaluate(() => (window as unknown as { heard: { origin: string; data: { type?: string; found?: Record<string, { ok: boolean; value?: string; error?: string }> } }[] }).heard);

  // The SDK's ready, as the page's handshake demands it: from origin "null", naming the instance.
  const ready = heard.find((m) => m.data?.type === "player-one-app:ready");
  expect(ready).toEqual({ origin: "null", data: { type: "player-one-app:ready", instanceId: INSTANCE } });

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
  // Nothing the app tried reached the network.
  expect(reached).toEqual([]);
  expect(errors).toEqual([]);
  await page.screenshot({ path: process.env.APP_SHOTS_DIR ? path.join(process.env.APP_SHOTS_DIR, "app-frame-opacity.png") : test.info().outputPath("app-frame-opacity.png") });
});
