import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ProviderRecord } from "../../agents/providers/store.js";
import { sha256Hex } from "./bootstrap-html.js";
import { CLIPROXY_VERSION_PROBE_PATH, SUPPORTED_CLIPROXY_VERSION_RANGE } from "./config.js";
import { validateRouterPanelHtml } from "./html-isolation.js";
import { resetRouterManagementHoldsForTests } from "./management-hold.js";
import { createRouterPanelHttpHandler } from "./proxy.js";
import { mintRouterSigninCode, resetRouterSigninForTests } from "./signin.js";
import {
  extractCliProxyVersionHeader,
  isSupportedCliProxyVersion,
  parseCliProxyVersion,
  probeRouterVersion,
} from "./version-check.js";

const VALID_UPGRADED_PANEL_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" />
    <title>CLI Proxy API Management Center v1.29.5</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module">
      // Inline JS string mentioning <base> and https://github.com/router-for-me/CLIProxyAPI must not false-positive.
      window.__panelDoc = "<base href='https://example.com/'><iframe src='https://example.com/'>";
    </script>
  </body>
</html>`;

const REAL_MANAGEMENT_KEY = "real-mgmt-version-check-key-fixture"; // secret-scan-ok -- unit test fixture
const VAULT_ITEM_ID = "vault-mgmt-key-version";

afterEach(() => {
  resetRouterManagementHoldsForTests();
  resetRouterSigninForTests();
});

describe("CLIProxyAPI version parsing & supported range (>=8.0.0 <9.0.0)", () => {
  it("pins the read-only version probe path and supported semver range", () => {
    expect(CLIPROXY_VERSION_PROBE_PATH).toBe("/v0/management/debug");
    expect(SUPPORTED_CLIPROXY_VERSION_RANGE).toBe(">=8.0.0 <9.0.0");
  });

  it("accepts 8.0.52, 8.1.14, v-prefixed, and pre-release 8.x builds", () => {
    expect(isSupportedCliProxyVersion("8.0.52")).toMatchObject({ ok: true, version: "8.0.52" });
    expect(isSupportedCliProxyVersion("8.1.14")).toMatchObject({ ok: true, version: "8.1.14" });
    expect(isSupportedCliProxyVersion("v8.1.14")).toMatchObject({ ok: true, version: "8.1.14" });
    expect(isSupportedCliProxyVersion("8.0.0")).toMatchObject({ ok: true, version: "8.0.0" });
    expect(isSupportedCliProxyVersion("8.2.0-rc.1+abc123")).toMatchObject({ ok: true, version: "8.2.0-rc.1" });
    expect(parseCliProxyVersion("v8.1.14")).toEqual({
      major: 8,
      minor: 1,
      patch: 14,
      normalized: "8.1.14",
    });
  });

  it("rejects unsupported major versions, 8.0.0 pre-releases, dev builds, and missing versions", () => {
    expect(isSupportedCliProxyVersion("7.9.9")).toEqual({
      ok: false,
      reason: "unsupported_version",
      observed: "7.9.9",
    });
    expect(isSupportedCliProxyVersion("9.0.0")).toEqual({
      ok: false,
      reason: "unsupported_version",
      observed: "9.0.0",
    });
    expect(isSupportedCliProxyVersion("8.0.0-alpha.1")).toEqual({
      ok: false,
      reason: "unsupported_version",
      observed: "8.0.0-alpha.1",
    });
    expect(isSupportedCliProxyVersion("dev")).toEqual({
      ok: false,
      reason: "invalid_version",
      observed: "dev",
    });
    expect(isSupportedCliProxyVersion("")).toEqual({ ok: false, reason: "missing_version" });
    expect(isSupportedCliProxyVersion(undefined)).toEqual({ ok: false, reason: "missing_version" });
  });

  it("extracts X-CPA-VERSION first and falls back to X-Server-Version", () => {
    expect(
      extractCliProxyVersionHeader(new Headers({ "X-CPA-VERSION": "8.1.14", "X-Server-Version": "8.0.52" })),
    ).toBe("8.1.14");
    expect(extractCliProxyVersionHeader(new Headers({ "X-Server-Version": "8.0.52" }))).toBe("8.0.52");
    expect(extractCliProxyVersionHeader(new Headers())).toBeUndefined();
  });
});

describe("structural HTML origin-isolation checks", () => {
  it("accepts a self-contained Management Center HTML document including data: icons and inline JS strings", () => {
    expect(validateRouterPanelHtml(VALID_UPGRADED_PANEL_HTML)).toEqual({ ok: true });
  });

  it("rejects non-HTML, <base>, <meta http-equiv='refresh'>, and external-origin executable/framing tags", () => {
    expect(validateRouterPanelHtml('{"error":"not found"}')).toMatchObject({ ok: false, code: "not_html_document" });
    expect(validateRouterPanelHtml("")).toMatchObject({ ok: false, code: "not_html_document" });
    expect(
      validateRouterPanelHtml(
        '<!doctype html><html><head><base href="https://evil.example/"></head><body></body></html>',
      ),
    ).toMatchObject({ ok: false, code: "forbidden_base_tag" });
    expect(
      validateRouterPanelHtml(
        '<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://evil.example/"></head><body></body></html>',
      ),
    ).toMatchObject({ ok: false, code: "forbidden_meta_refresh" });
    expect(
      validateRouterPanelHtml(
        '<!doctype html><html><head><script src="https://cdn.evil.example/app.js"></script></head><body></body></html>',
      ),
    ).toMatchObject({ ok: false, code: "external_origin_reference" });
    expect(
      validateRouterPanelHtml(
        '<!doctype html><html><head><script src="//cdn.evil.example/app.js"></script></head><body></body></html>',
      ),
    ).toMatchObject({ ok: false, code: "external_origin_reference" });
    expect(
      validateRouterPanelHtml(
        '<!doctype html><html><head><link rel="stylesheet" href="https://evil.example/s.css"></head><body></body></html>',
      ),
    ).toMatchObject({ ok: false, code: "external_origin_reference" });
    expect(
      validateRouterPanelHtml(
        '<!doctype html><html><head></head><body><iframe src="https://evil.example/frame"></iframe></body></html>',
      ),
    ).toMatchObject({ ok: false, code: "external_origin_reference" });
    expect(
      validateRouterPanelHtml(
        '<!doctype html><html><head></head><body><form action="https://evil.example/steal"></form></body></html>',
      ),
    ).toMatchObject({ ok: false, code: "external_origin_reference" });
  });
});

describe("probeRouterVersion IP-ban hold discipline", () => {
  it("never retries on 401/403 and engages guardRouterManagementFetch hold immediately", async () => {
    let calls = 0;
    const fetchFn: typeof fetch = async () => {
      calls += 1;
      return new Response('{"error":"invalid management key"}', { status: 401 });
    };
    const now = () => 1_764_800_000_000;

    const first = await probeRouterVersion({
      instanceId: "cliproxy",
      upstreamRoot: "http://127.0.0.1:8317",
      managementKey: "wrong-key-fixture", // secret-scan-ok -- negative test fixture
      fetchFn,
      now,
    });
    expect(first).toMatchObject({ ok: false, code: "auth_rejected" });
    expect(calls).toBe(1);

    // Second probe with the same rejected key must hit the hold and make ZERO upstream network calls.
    const second = await probeRouterVersion({
      instanceId: "cliproxy",
      upstreamRoot: "http://127.0.0.1:8317",
      managementKey: "wrong-key-fixture", // secret-scan-ok -- negative test fixture
      fetchFn,
      now,
    });
    expect(second).toMatchObject({ ok: false, code: "auth_rejected" });
    expect(calls).toBe(1);
  });
});

describe("version-aware Open Management proxy end-to-end", () => {
  let upstreamServer: Server;
  let upstreamOrigin = "";
  let proxyServer: Server;
  let proxyOrigin = "";
  let advertisedVersion: string | undefined = "8.1.14";
  let servedHtml = VALID_UPGRADED_PANEL_HTML;
  let probeStatus = 200;
  let probeHits = 0;
  let activePinnedSha256: string | undefined;

  async function openAuthenticatedSession(): Promise<string> {
    const { code } = mintRouterSigninCode({
      instanceId: "cliproxy",
      managementKeyVaultItemId: VAULT_ITEM_ID,
      upstreamRoot: upstreamOrigin,
    });
    const res = await fetch(`${proxyOrigin}/__router__/cliproxy/signin?code=${encodeURIComponent(code)}`);
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).toContain("p1_router_ui=");
    return cookie;
  }

  beforeAll(async () => {
    upstreamServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === CLIPROXY_VERSION_PROBE_PATH) {
        probeHits += 1;
        res.statusCode = probeStatus;
        res.setHeader("Content-Type", "application/json");
        if (advertisedVersion !== undefined) {
          res.setHeader("X-CPA-VERSION", advertisedVersion);
        }
        res.end(JSON.stringify(probeStatus === 200 ? { debug: false } : { error: "unauthorized" }));
        return;
      }
      if (req.url === "/management.html") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(servedHtml);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
    upstreamOrigin = `http://127.0.0.1:${(upstreamServer.address() as AddressInfo).port}`;

    const handler = createRouterPanelHttpHandler({
      resolveRouterOrigin: () => proxyOrigin,
      getProvider: (id): ProviderRecord | undefined =>
        id === "cliproxy"
          ? {
              id: "cliproxy",
              type: "cliproxy",
              baseUrl: `${upstreamOrigin}/v1`,
              enabled: true,
              discovery: true,
              position: 0,
              meta: {
                routerPanel: {
                  managementKeyVaultItemId: VAULT_ITEM_ID,
                  ...(activePinnedSha256 ? { pinnedSha256: activePinnedSha256 } : {}),
                },
              },
            }
          : undefined,
      readManagementKey: async () => ({ ok: true, secret: REAL_MANAGEMENT_KEY }), // secret-scan-ok -- fixture
    });

    proxyServer = createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    proxyOrigin = `http://127.0.0.1:${(proxyServer.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    advertisedVersion = "8.1.14";
    servedHtml = VALID_UPGRADED_PANEL_HTML;
    probeStatus = 200;
    probeHits = 0;
    activePinnedSha256 = undefined;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  });

  it("opens upgraded management.html without pinnedSha256 on CLIProxyAPI 8.0.52 and 8.1.14", async () => {
    for (const version of ["8.0.52", "8.1.14"]) {
      advertisedVersion = version;
      const cookie = await openAuthenticatedSession();
      const res = await fetch(`${proxyOrigin}/__router__/cliproxy/`, { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("cli-proxy-auth");
      expect(body).not.toContain(REAL_MANAGEMENT_KEY);
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    }
    expect(probeHits).toBe(2);
  });

  it("fails closed with 502 on unsupported major versions (9.0.0, 7.9.9) or missing version header", async () => {
    for (const version of ["9.0.0", "7.9.9", undefined]) {
      advertisedVersion = version;
      const cookie = await openAuthenticatedSession();
      const res = await fetch(`${proxyOrigin}/__router__/cliproxy/`, { headers: { Cookie: cookie } });
      expect(res.status).toBe(502);
      const body = await res.text();
      expect(body).toContain(SUPPORTED_CLIPROXY_VERSION_RANGE);
    }
  });

  it("fails closed with 502 when management.html breaks structural HTML origin isolation", async () => {
    servedHtml =
      '<!doctype html><html><head><base href="https://evil.example/"></head><body><script></script></body></html>';
    const cookie = await openAuthenticatedSession();
    const res = await fetch(`${proxyOrigin}/__router__/cliproxy/`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("<base>");
  });

  it("honours optional operator-configured pinnedSha256 when explicitly set", async () => {
    activePinnedSha256 = sha256Hex(Buffer.from(VALID_UPGRADED_PANEL_HTML, "utf8"));
    const cookie = await openAuthenticatedSession();
    const okRes = await fetch(`${proxyOrigin}/__router__/cliproxy/`, { headers: { Cookie: cookie } });
    expect(okRes.status).toBe(200);
    expect(probeHits).toBe(0);

    // Changing HTML under an explicit operator pin fails closed with 502.
    servedHtml = "<!doctype html><html><head></head><body><p>changed</p></body></html>";
    const badRes = await fetch(`${proxyOrigin}/__router__/cliproxy/`, { headers: { Cookie: cookie } });
    expect(badRes.status).toBe(502);
    expect(await badRes.text()).toContain("integrity check failed");
  });
});
