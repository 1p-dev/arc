/**
 * Real-Chromium two-origin isolation proof for the gateway-proxied router
 * management panel (A-1128-06 Step 4), modeled on
 * `runtime/src/agents/tools/host-site.content-origin.chromium.test.ts`.
 *
 * Verifies in a real Chromium browser:
 * 1. Opening `/__router__/cliproxy/signin?code=...` from Arc's UI origin lands
 *    on the dedicated router origin (`router.test`), sets an HttpOnly
 *    SameSite=Strict cookie, bounces cleanly to `/__router__/cliproxy/`, and
 *    auto-logs into Management Center via the `enc::v2::` bootstrap shim with
 *    a per-session CSRF token (never the real Vault key).
 * 2. The panel on `router.test` cannot read Arc UI's `localStorage` device
 *    identity (`agency-device-identity-v1`, `player-one-device-auth`), cannot
 *    read the `HttpOnly` session cookie via `document.cookie`, and has
 *    `window.opener === null`.
 * 3. An untrusted agent page on the content origin (`pages.test`) cannot call
 *    the router panel API cross-origin with credentials.
 *
 * Skipped, saying so, on a host without Chromium.
 */

import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ProviderRecord } from "../../agents/providers/store.js";
import {
  answerRouterHostRequest,
  isRouterHostRequest,
  resetRouterOriginWarningForTests,
  setRouterHostHandler,
} from "../router-origin.js";
import { sha256Hex } from "./bootstrap-html.js";
import { createRouterPanelHttpHandler } from "./proxy.js";
import { mintRouterSigninCode, resetRouterSigninForTests } from "./signin.js";

process.env.PLAYWRIGHT_BROWSERS_PATH ??= path.join(os.userInfo().homedir, ".cache", "ms-playwright");
const { chromium } = await import("playwright-core");
const { resolvePdfChromium } = await import("../../workspaces/pdf-export/chromium-pdf.runtime.js");
const executablePath = resolvePdfChromium();

function canLaunchChromium(bin: string | undefined): boolean {
  if (!bin) {
    return false;
  }
  try {
    execFileSync(bin, ["--version"], { stdio: "ignore", timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

const chromiumAvailable = canLaunchChromium(executablePath);

const IDENTITY_KEY = "agency-device-identity-v1";
const DEVICE_AUTH_KEY = "player-one-device-auth";
const FAKE_IDENTITY = "FAKE-DEVICE-IDENTITY-PRIVATE-KEY"; // secret-scan-ok -- fixture
const FAKE_DEVICE_AUTH = "FAKE-DEVICE-AUTH-TOKEN"; // secret-scan-ok -- fixture
const REAL_MANAGEMENT_KEY = "real-cliproxy-mgmt-key-chromium-test"; // secret-scan-ok -- fixture
const VAULT_ITEM_ID = "vault-cliproxy-mgmt-chromium";
const ROUTER_HOST = "router.test";
const CONTENT_HOST = "pages.test";

/**
 * Stand-in Management Center v1.27.2 bundle: decodes `enc::v2::` from
 * `localStorage['cli-proxy-auth']` using the exact v1.27.2 algorithm, calls
 * `<apiBase>/v8/management/config` with `Authorization: Bearer <managementKey>`,
 * and attempts to read Arc UI's storage + `document.cookie`.
 */
const PANEL_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>CLIProxy Management</title></head><body><main id="app">Loading…</main><script type="module">
(async () => {
  const ENC_PREFIX = "enc::v2::";
  const SALT = "cli-proxy-api-webui::secure-storage";
  const deobfuscate = (raw) => {
    if (!raw || !raw.startsWith(ENC_PREFIX)) return null;
    const bin = atob(raw.slice(ENC_PREFIX.length));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const key = new TextEncoder().encode(SALT + "|" + window.location.host);
    const out = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) out[i] = bytes[i] ^ key[i % key.length];
    return new TextDecoder().decode(out);
  };
  const rawAuth = localStorage.getItem("cli-proxy-auth");
  const isLoggedIn = localStorage.getItem("isLoggedIn");
  const parsed = rawAuth ? JSON.parse(deobfuscate(rawAuth)) : null;
  const apiBase = parsed?.state?.apiBase || "";
  const managementKey = parsed?.state?.managementKey || "";
  let apiStatus = 0;
  let apiData = null;
  try {
    const res = await fetch(apiBase + "/v8/management/config", {
      headers: { Authorization: "Bearer " + managementKey },
    });
    apiStatus = res.status;
    apiData = await res.json();
  } catch (err) {
    apiData = { error: String(err) };
  }
  const report = {
    origin: self.origin,
    isLoggedIn,
    hasEncV2: Boolean(rawAuth && rawAuth.startsWith(ENC_PREFIX)),
    apiBase,
    managementKeyPrefix: managementKey.slice(0, 7),
    hasRealKeyInStorage: JSON.stringify(parsed || "").includes(${JSON.stringify(REAL_MANAGEMENT_KEY)}),
    identity: localStorage.getItem(${JSON.stringify(IDENTITY_KEY)}),
    deviceAuth: localStorage.getItem(${JSON.stringify(DEVICE_AUTH_KEY)}),
    cookie: document.cookie,
    hasOpener: window.opener !== null,
    apiStatus,
    apiData,
  };
  document.getElementById("app").textContent = "Connected: " + JSON.stringify(apiData);
  document.title = "panel-report:" + JSON.stringify(report);
})();
</script></body></html>`;

const PANEL_SHA256 = sha256Hex(Buffer.from(PANEL_HTML, "utf8"));

describe.skipIf(!chromiumAvailable)("router panel isolated origin in Chromium (A-1128-06 Step 4)", () => {
  let upstreamServer: Server;
  let upstreamOrigin = "";
  let gatewayServer: Server;
  let gatewayPort = 0;
  let upstreamAuthSeen = "";
  let upstreamCookieSeen = "";

  beforeAll(async () => {
    upstreamServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/management.html") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(PANEL_HTML);
        return;
      }
      if (req.url === "/v8/management/config") {
        upstreamAuthSeen = String(req.headers.authorization ?? "");
        upstreamCookieSeen = String(req.headers.cookie ?? "");
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.setHeader("X-CPA-Version", "8.0.52");
        res.end(JSON.stringify({ server: "cliproxy-v8.0.52", accounts: 2 }));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
    upstreamOrigin = `http://127.0.0.1:${(upstreamServer.address() as AddressInfo).port}`;

    const providers = new Map<string, ProviderRecord>([
      [
        "cliproxy",
        {
          id: "cliproxy",
          type: "cliproxy",
          baseUrl: `${upstreamOrigin}/v1`,
          enabled: true,
          discovery: true,
          position: 0,
          meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID, pinnedSha256: PANEL_SHA256 } },
        },
      ],
    ]);

    gatewayServer = createServer((req, res) => {
      const routerOrigin = `http://${ROUTER_HOST}:${gatewayPort}`;
      if (isRouterHostRequest(req, routerOrigin)) {
        void answerRouterHostRequest(req, res);
        return;
      }
      if (req.url === "/ui") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          `<!doctype html><html><head><title>Arc UI</title></head><body><a id="open-router-panel" href="/admin/routers/cliproxy" target="_blank" rel="noopener noreferrer">Open Router Panel</a><script>localStorage.setItem(${JSON.stringify(IDENTITY_KEY)}, ${JSON.stringify(FAKE_IDENTITY)});localStorage.setItem(${JSON.stringify(DEVICE_AUTH_KEY)}, ${JSON.stringify(FAKE_DEVICE_AUTH)});</script></body></html>`,
        );
        return;
      }
      if (req.url === "/admin/routers/cliproxy") {
        const { code } = mintRouterSigninCode({
          instanceId: "cliproxy",
          managementKeyVaultItemId: VAULT_ITEM_ID,
          upstreamRoot: upstreamOrigin,
        });
        const signinUrl = `${routerOrigin}/__router__/cliproxy/signin?code=${encodeURIComponent(code)}`;
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          `<!doctype html><html><body><script>window.location.replace(${JSON.stringify(signinUrl)});</script></body></html>`,
        );
        return;
      }
      if (req.url === "/__files__/agent-page/") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end("<!doctype html><html><head><title>Agent Page</title></head><body>agent</body></html>");
        return;
      }
      res.statusCode = 404;
      res.end("Not Found");
    });
    await new Promise<void>((resolve) => gatewayServer.listen(0, "127.0.0.1", resolve));
    gatewayPort = (gatewayServer.address() as AddressInfo).port;

    const routerOrigin = `http://${ROUTER_HOST}:${gatewayPort}`;
    setRouterHostHandler(
      createRouterPanelHttpHandler({
        resolveRouterOrigin: () => routerOrigin,
        getProvider: (id) => providers.get(id),
        readManagementKey: async () => ({ ok: true, secret: REAL_MANAGEMENT_KEY }), // secret-scan-ok -- test fixture
      }),
    );
  });

  afterEach(() => {
    resetRouterSigninForTests();
    resetRouterOriginWarningForTests();
    upstreamAuthSeen = "";
    upstreamCookieSeen = "";
  });

  afterAll(async () => {
    setRouterHostHandler(undefined);
    await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  });

  it("auto-logs into Management Center on router.test while isolating Arc UI storage and blocking content-origin reads", async () => {
    const browser = await chromium.launch({
      executablePath,
      args: ["--no-sandbox", `--host-resolver-rules=MAP ${ROUTER_HOST} 127.0.0.1, MAP ${CONTENT_HOST} 127.0.0.1`],
    });
    try {
      const context = await browser.newContext();
      const uiOrigin = `http://127.0.0.1:${gatewayPort}`;
      const routerOrigin = `http://${ROUTER_HOST}:${gatewayPort}`;
      const contentOrigin = `http://${CONTENT_HOST}:${gatewayPort}`;

      // 1. Seed Arc UI localStorage on the UI origin.
      const uiPage = await context.newPage();
      await uiPage.goto(`${uiOrigin}/ui`, { waitUntil: "load" });
      expect(await uiPage.evaluate((k) => localStorage.getItem(k), IDENTITY_KEY)).toBe(FAKE_IDENTITY);

      // 2. Click the native `<a target="_blank" rel="noopener noreferrer">` launch link under real user activation.
      const [panelPage] = await Promise.all([context.waitForEvent("page"), uiPage.click("#open-router-panel")]);
      await panelPage.waitForFunction(() => document.title.startsWith("panel-report:"), { timeout: 10_000 });
      const title = await panelPage.title();
      const report = JSON.parse(title.slice("panel-report:".length)) as {
        origin: string;
        isLoggedIn: string;
        hasEncV2: boolean;
        apiBase: string;
        managementKeyPrefix: string;
        hasRealKeyInStorage: boolean;
        identity: string | null;
        deviceAuth: string | null;
        cookie: string;
        hasOpener: boolean;
        apiStatus: number;
        apiData: { server?: string; accounts?: number };
      };

      expect(report.origin).toBe(routerOrigin);
      expect(report.isLoggedIn).toBe("true");
      expect(report.hasEncV2).toBe(true);
      expect(report.apiBase).toBe(`${routerOrigin}/__router__/cliproxy`);
      expect(report.managementKeyPrefix).toBe("arc_rp_");
      expect(report.hasRealKeyInStorage).toBe(false);
      expect(report.identity).toBeNull();
      expect(report.deviceAuth).toBeNull();
      expect(report.cookie).not.toContain("p1_router_ui");
      expect(report.hasOpener).toBe(false);
      expect(report.apiStatus).toBe(200);
      expect(report.apiData).toEqual({ server: "cliproxy-v8.0.52", accounts: 2 });
      expect(upstreamAuthSeen).toBe(`Bearer ${REAL_MANAGEMENT_KEY}`);
      expect(upstreamCookieSeen).toBe("");

      // 3. Untrusted agent page on content origin cannot reach the router API cross-origin.
      const contentPage = await context.newPage();
      await contentPage.goto(`${contentOrigin}/__files__/agent-page/`, { waitUntil: "load" });
      const crossFetchFailed = await contentPage.evaluate(async (target) => {
        try {
          await fetch(target, { credentials: "include" });
          return false;
        } catch {
          return true;
        }
      }, `${routerOrigin}/__router__/cliproxy/v8/management/config`);
      expect(crossFetchFailed).toBe(true);
    } finally {
      await browser.close();
    }
  }, 30_000);
});
