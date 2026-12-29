import * as fs from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
  type ProviderRecord,
} from "../../agents/providers/store.js";
import type { VaultService } from "../../vault/service.js";
import type { VaultStoredItem } from "../../vault/types.js";
import { ADMIN_SCOPE, isAdminOnlyMethod, resolveRequiredOperatorScopeForMethod } from "../method-scopes.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { providersHandlers } from "../server-methods/providers.js";
import type { GatewayClient } from "../server-methods/types.js";
import type { RouterAccountsView } from "./accounts.js";
import {
  injectRouterPanelBootstrap,
  isAllowedPanelSha256,
  obfuscateManagementCenterAuth,
  sha256Hex,
} from "./bootstrap-html.js";
import {
  DEFAULT_PINNED_MANAGEMENT_CENTER_SHA256,
  normalizeRouterUpstreamRootUrl,
  resolveEnabledRouterTarget,
} from "./config.js";
import {
  createRouterPanelHttpHandler,
  hasUnsafeRawPath,
  resetRouterPanelWriteSyncForTests,
  ROUTER_PANEL_CSP,
} from "./proxy.js";
import { createRouterPanelRpcHandlers, isAuthoritativeRouterOperator, type RouterPanelStatusResponse } from "./rpc.js";
import {
  forgetRouterPanelSessions,
  matchesSessionCsrfToken,
  mintRouterSigninCode,
  redeemRouterSigninCode,
  resetRouterSigninForTests,
  resolveRouterSession,
} from "./signin.js";
import { readRouterManagementKeySecret, validateRouterManagementKeyVaultItem } from "./vault-key.js";

const FIXTURE_HTML =
  '<!doctype html><html><head><title>CLIProxy Panel</title></head><body><script type="module">window.__loaded=true;</script></body></html>';
const FIXTURE_SHA256 = sha256Hex(Buffer.from(FIXTURE_HTML, "utf8"));
const REAL_MANAGEMENT_KEY = "real-mgmt-secret-fixture-value-1234"; // secret-scan-ok -- unit test fixture
const VAULT_ITEM_ID = "vault-mgmt-key-1";

function deobfuscateV2(payload: string, host: string): string {
  const prefix = "enc::v2::";
  expect(payload.startsWith(prefix)).toBe(true);
  const bytes = Buffer.from(payload.slice(prefix.length), "base64");
  const key = Buffer.from(`cli-proxy-api-webui::secure-storage|${host}`, "utf8");
  const out = Buffer.allocUnsafe(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    out[i] = bytes[i] ^ key[i % key.length];
  }
  return out.toString("utf8");
}

function makeOperatorClient(overrides?: { role?: string; scopes?: string[] }): GatewayClient {
  return {
    connect: {
      role: overrides?.role ?? "operator",
      scopes: overrides?.scopes ?? [ADMIN_SCOPE],
      client: {
        id: GATEWAY_CLIENT_IDS.WEBCHAT_UI,
        displayName: "Arc Web UI",
      },
    },
  } as unknown as GatewayClient;
}

function makeAgentToolClient(): GatewayClient {
  return {
    connect: {
      client: {
        id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
        displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
      },
    },
  } as unknown as GatewayClient;
}

afterEach(() => {
  resetRouterSigninForTests();
});

describe("router-panel bootstrap & config", () => {
  it("matches Management Center v1.27.2 enc::v2:: XOR obfuscation byte-for-byte", () => {
    const host = "mai-router.1p-ugc.example";
    const json = JSON.stringify({
      state: { apiBase: `https://${host}/__router__/cliproxy`, managementKey: "arc_rp_abc" },
      version: 0,
    });
    const obfuscated = obfuscateManagementCenterAuth(json, host);
    expect(deobfuscateV2(obfuscated, host)).toBe(json);
  });

  it("keeps pinnedSha256 strictly optional (no mandatory v1.27.2 pin) while enforcing an explicit operator pin", () => {
    expect(DEFAULT_PINNED_MANAGEMENT_CENTER_SHA256).toEqual([]);
    expect(isAllowedPanelSha256(FIXTURE_SHA256)).toBe(true);
    expect(isAllowedPanelSha256("not-a-sha")).toBe(false);
    expect(isAllowedPanelSha256(FIXTURE_SHA256, FIXTURE_SHA256)).toBe(true);
    expect(isAllowedPanelSha256("0".repeat(64), FIXTURE_SHA256)).toBe(false);
    expect(isAllowedPanelSha256(FIXTURE_SHA256, "not-a-sha")).toBe(false);
  });

  it("injects bootstrap script before the bundle and escapes script-closing sequences", () => {
    const out = injectRouterPanelBootstrap(FIXTURE_HTML, {
      instanceId: "cliproxy",
      csrfToken: "arc_rp_</script><img src=x>", // secret-scan-ok -- XSS escaping fixture
    });
    const headIdx = out.indexOf("<head>");
    const moduleIdx = out.indexOf('<script type="module">');
    const bootIdx = out.indexOf("cli-proxy-auth");
    expect(bootIdx).toBeGreaterThan(headIdx);
    expect(bootIdx).toBeLessThan(moduleIdx);
    expect(out).not.toContain("arc_rp_</script>");
    expect(out).toContain("\\u003c/script\\u003e");
  });

  it("normalizes CLIProxy wire URLs to their root and rejects credentials or bad schemes", () => {
    expect(normalizeRouterUpstreamRootUrl("http://127.0.0.1:8317/v1")).toBe("http://127.0.0.1:8317");
    expect(normalizeRouterUpstreamRootUrl("https://router.example/cpa/openai/v1/chat/completions")).toBe(
      "https://router.example/cpa",
    );
    expect(normalizeRouterUpstreamRootUrl("http://user:pass@127.0.0.1:8317/v1")).toBeUndefined(); // secret-scan-ok -- userinfo rejection fixture
    expect(normalizeRouterUpstreamRootUrl("file:///etc/passwd")).toBeUndefined();
    expect(normalizeRouterUpstreamRootUrl("http://127.0.0.1:8317/v1?x=1")).toBeUndefined();
  });

  it("flags unsafe raw paths before URL decoding", () => {
    for (const bad of [
      "/__router__/cliproxy/../secret",
      "/__router__/cliproxy/%2e%2e/secret",
      "/__router__/cliproxy/v8%2fmanagement/config",
      "/__router__/cliproxy/v8\\management",
      "/__router__/cliproxy//v8/management/config",
      "/__router__/cliproxy/v8/management/config\x00",
    ]) {
      expect(hasUnsafeRawPath(bad), bad).toBe(true);
    }
    expect(hasUnsafeRawPath("/__router__/cliproxy/v8/management/config")).toBe(false);
  });
});

describe("router-panel signin store", () => {
  it("spends one-time codes once, binds sessions to instance + Vault item + canonical upstream, and evicts on forget", () => {
    const binding = {
      instanceId: "cliproxy",
      managementKeyVaultItemId: VAULT_ITEM_ID,
      upstreamRoot: "http://127.0.0.1:8317",
    };
    const { code } = mintRouterSigninCode(binding, 1_000);

    // Wrong instance spends and invalidates the code.
    expect(
      redeemRouterSigninCode(
        code,
        { instanceId: "other", managementKeyVaultItemId: VAULT_ITEM_ID, upstreamRoot: binding.upstreamRoot },
        2_000,
      ),
    ).toBeNull();
    expect(redeemRouterSigninCode(code, binding, 2_000)).toBeNull();

    // Changed upstream root rejects code redemption.
    const { code: movedCode } = mintRouterSigninCode(binding, 1_000);
    expect(
      redeemRouterSigninCode(
        movedCode,
        { instanceId: "cliproxy", managementKeyVaultItemId: VAULT_ITEM_ID, upstreamRoot: "http://127.0.0.1:9999" },
        2_000,
      ),
    ).toBeNull();

    // Fresh code redeems once.
    const { code: code2 } = mintRouterSigninCode(binding, 1_000);
    const redeemed = redeemRouterSigninCode(code2, binding, 2_000);
    if (!redeemed) {
      throw new Error("expected redeemed session");
    }
    expect(redeemRouterSigninCode(code2, binding, 2_000)).toBeNull();

    const cookieHeader = `__Host-p1_router_ui=${redeemed.sessionToken}`;
    const resolved = resolveRouterSession(cookieHeader, binding, true, 3_000);
    if (!resolved) {
      throw new Error("expected resolved session");
    }
    expect(resolved.csrfToken).toBe(redeemed.csrfToken);
    expect(matchesSessionCsrfToken(resolved.csrfToken, `Bearer ${redeemed.csrfToken}`)).toBe(true);
    expect(matchesSessionCsrfToken(resolved.csrfToken, "Bearer arc_rp_wrong")).toBe(false);

    // Wrong instance, rotated vault item, or moved canonical upstream fails.
    expect(
      resolveRouterSession(
        cookieHeader,
        { instanceId: "other", managementKeyVaultItemId: VAULT_ITEM_ID, upstreamRoot: binding.upstreamRoot },
        true,
        3_000,
      ),
    ).toBeNull();
    expect(
      resolveRouterSession(
        cookieHeader,
        { instanceId: "cliproxy", managementKeyVaultItemId: "vault-2", upstreamRoot: binding.upstreamRoot },
        true,
        3_000,
      ),
    ).toBeNull();
    expect(
      resolveRouterSession(
        cookieHeader,
        { instanceId: "cliproxy", managementKeyVaultItemId: VAULT_ITEM_ID, upstreamRoot: "http://127.0.0.1:9999" },
        true,
        3_000,
      ),
    ).toBeNull();

    forgetRouterPanelSessions("cliproxy");
    expect(resolveRouterSession(cookieHeader, binding, true, 3_000)).toBeNull();
  });
});

describe("routers.panel.* RPCs & scopes", () => {
  it("registers all seven methods under ADMIN_SCOPE", () => {
    for (const method of [
      "routers.panel.status",
      "routers.panel.setManagementKey",
      "routers.panel.clearManagementKey",
      "routers.panel.signin",
      "routers.panel.nameAccounts",
      "routers.panel.sync",
      "routers.panel.rotateClientKey",
    ]) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe("operator.admin");
      expect(isAdminOnlyMethod(method), method).toBe(true);
    }
  });

  it("refuses non-operator callers, non-cliproxy providers, and missing isolated origin", async () => {
    let stored: Record<string, ProviderRecord> = {
      cliproxy: {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        enabled: true,
        discovery: true,
        position: 0,
      },
      openai: {
        id: "openai",
        type: "openai",
        enabled: true,
        discovery: false,
        position: 1,
      },
    };
    let routerOrigin: string | undefined = undefined;
    const namings: string[] = [];
    const handlers = createRouterPanelRpcHandlers({
      nameAccounts: async (provider) => {
        namings.push(provider);
        return { ok: true, named: [], unverified: [], skipped: [], unknown: [] };
      },
      resolveRouterOrigin: () => routerOrigin,
      getProvider: (id) => stored[id],
      upsertProvider: (rec) => {
        stored[rec.id] = {
          ...stored[rec.id],
          ...rec,
          enabled: rec.enabled ?? true,
          discovery: rec.discovery ?? false,
        };
        return stored[rec.id];
      },
      validateVaultItem: async (itemId) =>
        itemId === VAULT_ITEM_ID
          ? { ok: true, item: { id: VAULT_ITEM_ID, name: "cliproxy-mgmt", title: "CLIProxy Management Key" } }
          : { ok: false, code: "unsafe_provenance", message: "unsafe item" },
    });

    const call = async (method: string, params: unknown, client: GatewayClient | null = makeOperatorClient()) => {
      let result: { ok: boolean; payload?: unknown; error?: { code: string; message: string; details?: unknown } } = {
        ok: false,
      };
      await handlers[method]({
        params: (params ?? {}) as Record<string, unknown>,
        respond: (ok: boolean, payload?: unknown, error?: { code: string; message: string; details?: unknown }) => {
          result = { ok, payload, error };
        },
        client,
        req: { type: "req", id: "1", method },
      } as never);
      return result;
    };

    // Agent tool over loopback is refused even with ADMIN_SCOPE.
    const fromAgent = await call("routers.panel.signin", { instanceId: "cliproxy" }, makeAgentToolClient());
    expect(fromAgent.ok).toBe(false);
    expect(fromAgent.error?.message).toContain("operator-only");
    // Naming the router's accounts is the operator's dialog alone (A-1201-12): an agent names them with its own confirm.
    const namingFromAgent = await call("routers.panel.nameAccounts", { instanceId: "cliproxy" }, makeAgentToolClient());
    expect(namingFromAgent.ok).toBe(false);
    expect(namingFromAgent.error?.message).toContain("operator-only");
    const namingNonRouter = await call("routers.panel.nameAccounts", { instanceId: "openai" });
    expect(namingNonRouter.ok).toBe(false);
    expect(namings).toEqual([]);

    // Non-cliproxy provider is refused.
    const nonRouter = await call("routers.panel.setManagementKey", {
      instanceId: "openai",
      vaultItemId: VAULT_ITEM_ID,
    });
    expect(nonRouter.ok).toBe(false);

    // Unsafe Vault item is refused.
    const unsafeKey = await call("routers.panel.setManagementKey", {
      instanceId: "cliproxy",
      vaultItemId: "anthropic-key",
    });
    expect(unsafeKey.ok).toBe(false);

    // Link valid Vault management key.
    const linked = await call("routers.panel.setManagementKey", {
      instanceId: "cliproxy",
      vaultItemId: VAULT_ITEM_ID,
      pinnedSha256: FIXTURE_SHA256,
    });
    expect(linked.ok).toBe(true);
    const statusWithoutOrigin = linked.payload as RouterPanelStatusResponse;
    expect(statusWithoutOrigin.managementKeyLinked).toBe(true);
    expect(statusWithoutOrigin.ready).toBe(false);
    expect(statusWithoutOrigin.reason).toBe("router_origin_not_configured");
    // Frank, 1 Dec: what the operator reads names what they get, never an env var or setup step.
    expect(statusWithoutOrigin.reasonDetail).not.toMatch(/PLAYER_ONE_|isolated origin/);

    // Sign-in fails closed when PLAYER_ONE_ROUTER_URL is unset.
    const signinNoOrigin = await call("routers.panel.signin", { instanceId: "cliproxy" });
    expect(signinNoOrigin.ok).toBe(false);
    expect((signinNoOrigin.error?.details as { reason?: string })?.reason).toBe("router_origin_not_configured");

    // With isolated origin set, sign-in mints a URL on that origin.
    routerOrigin = "https://mai-router.1p-ugc.example";
    const signinOk = await call("routers.panel.signin", { instanceId: "cliproxy" });
    expect(signinOk.ok).toBe(true);
    const payload = signinOk.payload as { url: string; routerOrigin: string };
    expect(payload.routerOrigin).toBe(routerOrigin);
    expect(payload.url.startsWith(`${routerOrigin}/__router__/cliproxy/signin?code=`)).toBe(true);

    // Clearing unlinks the management key.
    const cleared = await call("routers.panel.clearManagementKey", { instanceId: "cliproxy" });
    expect(cleared.ok).toBe(true);
    expect((cleared.payload as RouterPanelStatusResponse).managementKeyLinked).toBe(false);
  });

  it("exposes needsAutoNamingConsent on routers.panel.status only for linked routers with unnamed accounts and no saved or carried consent", async () => {
    const unnamedAccountsView: RouterAccountsView = {
      usageDays: 30,
      upstreams: [
        {
          id: "claude-code",
          company: "anthropic",
          kind: "subscription",
          label: "Claude Code",
          source: "management",
          modelCount: 2,
          accounts: [
            {
              ref: "r1",
              label: "claude-1",
              status: "active",
              nameState: "unnamed",
            },
          ],
        },
      ],
    };
    const namedAccountsView: RouterAccountsView = {
      usageDays: 30,
      upstreams: [
        {
          id: "claude-code",
          company: "anthropic",
          kind: "subscription",
          label: "Claude Code",
          source: "management",
          modelCount: 2,
          accounts: [
            {
              ref: "r1",
              label: "claude-1",
              status: "active",
              profileId: "cliproxy:a1",
            },
          ],
        },
      ],
    };

    let record: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID } },
    };
    let accountsView: RouterAccountsView | undefined = unnamedAccountsView;
    let vaultLocked = false;

    const handlers = createRouterPanelRpcHandlers({
      resolveRouterOrigin: () => undefined,
      getProvider: (id) => (id === "cliproxy" ? record : undefined),
      upsertProvider: (rec) => {
        record = { ...record, ...rec, enabled: rec.enabled ?? true, discovery: rec.discovery ?? false };
        return record;
      },
      readAccounts: () => accountsView,
      validateVaultItem: async (itemId) =>
        vaultLocked
          ? { ok: false, code: "locked", message: "Vault locked" }
          : itemId === VAULT_ITEM_ID || itemId === "vault-item-2"
            ? { ok: true, item: { id: itemId, name: "cliproxy-mgmt", title: "CLIProxy Management Key" } }
            : { ok: false, code: "unsafe_provenance", message: "unsafe" },
    });

    const getStatus = async () => {
      let payload: RouterPanelStatusResponse | undefined;
      await handlers["routers.panel.status"]({
        params: { instanceId: "cliproxy" },
        respond: (_ok: boolean, res?: unknown) => {
          payload = res as RouterPanelStatusResponse;
        },
        client: makeOperatorClient(),
        req: { type: "req", id: "1", method: "routers.panel.status" },
      } as never);
      return payload!;
    };

    // Pre-existing never-named router with linked key & unnamed accounts (even without PLAYER_ONE_ROUTER_URL) -> true.
    expect((await getStatus()).needsAutoNamingConsent).toBe(true);

    // No unnamed accounts -> falsy.
    accountsView = namedAccountsView;
    expect((await getStatus()).needsAutoNamingConsent).toBeFalsy();
    accountsView = unnamedAccountsView;

    // Vault locked -> falsy.
    vaultLocked = true;
    expect((await getStatus()).needsAutoNamingConsent).toBeFalsy();
    vaultLocked = false;

    // Disabled router -> falsy.
    record = { ...record, enabled: false };
    expect((await getStatus()).needsAutoNamingConsent).toBeFalsy();
    record = { ...record, enabled: true };

    // Carried consent via nextAccountNumber > 1 (mai shape) -> falsy.
    record = { ...record, meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID, nextAccountNumber: 7 } } };
    expect((await getStatus()).needsAutoNamingConsent).toBeFalsy();

    // Customer's own `a1` prefix with no Arc-advanced counter (nextAccountNumber unset or 1) -> still true!
    const customerA1AndUnnamedView: RouterAccountsView = {
      usageDays: 30,
      upstreams: [
        {
          id: "claude-code",
          company: "anthropic",
          kind: "subscription",
          label: "Claude Code",
          source: "management",
          modelCount: 2,
          accounts: [
            {
              ref: "acc-1",
              label: "claude-1",
              status: "active",
              profileId: "cliproxy:a1",
            },
            { ref: "acc-2", nameState: "unnamed", label: "claude-2", status: "active" },
          ],
        },
      ],
    };
    accountsView = customerA1AndUnnamedView;
    record = { ...record, meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID } } };
    expect((await getStatus()).needsAutoNamingConsent).toBe(true);
    record = { ...record, meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID, nextAccountNumber: 1 } } };
    expect((await getStatus()).needsAutoNamingConsent).toBe(true);
    accountsView = unnamedAccountsView;

    // After clearManagementKey + unconfirmed setManagementKey (even with counter > 1) -> true!
    record = { ...record, meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID, nextAccountNumber: 7 } } };
    await handlers["routers.panel.clearManagementKey"]({
      params: { instanceId: "cliproxy" },
      respond: () => {},
      client: makeOperatorClient(),
      req: { type: "req", id: "2", method: "routers.panel.clearManagementKey" },
    } as never);
    // Unlinked -> falsy.
    expect((await getStatus()).needsAutoNamingConsent).toBeFalsy();

    await handlers["routers.panel.setManagementKey"]({
      params: { instanceId: "cliproxy", vaultItemId: "vault-item-2" },
      respond: () => {},
      client: makeOperatorClient(),
      req: { type: "req", id: "3", method: "routers.panel.setManagementKey" },
    } as never);
    expect((await getStatus()).needsAutoNamingConsent).toBe(true);

    // Explicit saved consent for the active root + key -> falsy.
    record = {
      ...record,
      meta: {
        routerPanel: {
          managementKeyVaultItemId: "vault-item-2",
          nextAccountNumber: 7,
          namingConsent: { routerRoot: "http://127.0.0.1:8317", managementKeyVaultItemId: "vault-item-2" },
        },
      },
    };
    expect((await getStatus()).needsAutoNamingConsent).toBeFalsy();
  });
});

describe("router-panel HTTP proxy end-to-end & hostile security suite", () => {
  let upstreamServer: Server;
  let upstreamOrigin = "";
  let proxyServer: Server;
  let proxyOrigin = "";
  let upstreamMode: "ok" | "tampered" | "redirect" = "ok";
  let lastUpstreamAuth = "";
  let lastUpstreamCookie = "";
  let lastUpstreamPath = "";

  beforeAll(async () => {
    upstreamServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      lastUpstreamAuth = String(req.headers.authorization ?? "");
      lastUpstreamCookie = String(req.headers.cookie ?? "");
      lastUpstreamPath = req.url ?? "";

      if (req.url === "/management.html") {
        if (upstreamMode === "tampered") {
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/html");
          res.end("<html><body>tampered</body></html>");
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html");
        res.end(FIXTURE_HTML);
        return;
      }
      if (upstreamMode === "redirect") {
        res.statusCode = 302;
        res.setHeader("Location", "http://169.254.169.254/latest/meta-data/");
        res.end();
        return;
      }
      if (req.url?.startsWith("/v8/management/")) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Set-Cookie", "upstream_secret=should-be-stripped; Path=/"); // secret-scan-ok -- cookie stripping fixture
        res.setHeader("X-CPA-Version", "8.0.52");
        res.end(JSON.stringify({ ok: true, path: req.url, method: req.method }));
        return;
      }
      res.statusCode = 404;
      res.end("upstream 404");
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
          meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID, pinnedSha256: FIXTURE_SHA256 } },
        },
      ],
      [
        "cliproxy-b",
        {
          id: "cliproxy-b",
          type: "cliproxy",
          baseUrl: `${upstreamOrigin}/v1`,
          enabled: true,
          discovery: true,
          position: 1,
          meta: { routerPanel: { managementKeyVaultItemId: "vault-mgmt-key-2", pinnedSha256: FIXTURE_SHA256 } },
        },
      ],
    ]);

    const handler = createRouterPanelHttpHandler({
      resolveRouterOrigin: () => proxyOrigin,
      getProvider: (id) => providers.get(id),
      readManagementKey: async (itemId) =>
        itemId === VAULT_ITEM_ID
          ? { ok: true, secret: REAL_MANAGEMENT_KEY } // secret-scan-ok -- test fixture
          : { ok: false, message: "missing" },
    });

    proxyServer = createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    proxyOrigin = `http://127.0.0.1:${(proxyServer.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    upstreamMode = "ok";
    lastUpstreamAuth = "";
    lastUpstreamCookie = "";
    lastUpstreamPath = "";
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  });

  async function signIn(): Promise<{ cookie: string; csrfToken: string }> {
    const { code } = mintRouterSigninCode({
      instanceId: "cliproxy",
      managementKeyVaultItemId: VAULT_ITEM_ID,
      upstreamRoot: upstreamOrigin,
    });
    const signinRes = await fetch(`${proxyOrigin}/__router__/cliproxy/signin?code=${encodeURIComponent(code)}`);
    expect(signinRes.status).toBe(200);
    const setCookie = signinRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    const cookie = setCookie.split(";")[0];

    const htmlRes = await fetch(`${proxyOrigin}/__router__/cliproxy/`, {
      headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" },
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-security-policy")).toBe(ROUTER_PANEL_CSP);
    expect(htmlRes.headers.get("x-frame-options")).toBe("DENY");
    const html = await htmlRes.text();
    expect(html).not.toContain(REAL_MANAGEMENT_KEY);
    const match = /var k="(arc_rp_[A-Za-z0-9_-]+)"/.exec(html);
    if (!match?.[1]) {
      throw new Error("expected injected csrfToken");
    }
    return { cookie, csrfToken: match[1] };
  }

  it("authenticates via one-time code, injects real Vault key server-side, and strips upstream cookies", async () => {
    const { cookie, csrfToken } = await signIn();

    const apiRes = await fetch(`${proxyOrigin}/__router__/cliproxy/v8/management/config`, {
      method: "GET",
      headers: {
        Cookie: cookie,
        Authorization: `Bearer ${csrfToken}`,
        Origin: proxyOrigin,
        "Sec-Fetch-Site": "same-origin",
      },
    });
    expect(apiRes.status).toBe(200);
    expect(apiRes.headers.get("set-cookie")).toBeNull();
    expect(apiRes.headers.get("x-cpa-version")).toBe("8.0.52");
    expect(lastUpstreamAuth).toBe(`Bearer ${REAL_MANAGEMENT_KEY}`);
    expect(lastUpstreamCookie).toBe("");
    expect(lastUpstreamPath).toBe("/v8/management/config");
    const body = (await apiRes.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  it("blocks tampered management.html, CSRF bypasses, cross-instance reuse, traversal, redirects, and disallowed paths", async () => {
    const { cookie, csrfToken } = await signIn();

    // 1. Tampered HTML SHA-256 fails closed with 502.
    upstreamMode = "tampered";
    const tampered = await fetch(`${proxyOrigin}/__router__/cliproxy/`, {
      headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" },
    });
    expect(tampered.status).toBe(502);
    expect(await tampered.text()).toContain("integrity check failed");
    upstreamMode = "ok";

    // 2. Missing or wrong CSRF bearer token -> 401.
    const noCsrf = await fetch(`${proxyOrigin}/__router__/cliproxy/v8/management/config`, {
      headers: { Cookie: cookie, Origin: proxyOrigin, "Sec-Fetch-Site": "same-origin" },
    });
    expect(noCsrf.status).toBe(401);

    // 3. State-changing POST without Origin -> 403; wrong Origin -> 403; cross-site Sec-Fetch-Site -> 403.
    const noOriginPost = await fetch(`${proxyOrigin}/__router__/cliproxy/v8/management/api-keys`, {
      method: "POST",
      headers: { Cookie: cookie, Authorization: `Bearer ${csrfToken}`, "Sec-Fetch-Site": "same-origin" },
      body: "{}",
    });
    expect(noOriginPost.status).toBe(403);

    const badOriginPost = await fetch(`${proxyOrigin}/__router__/cliproxy/v8/management/api-keys`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Authorization: `Bearer ${csrfToken}`,
        Origin: "https://evil.example",
        "Sec-Fetch-Site": "same-origin",
      },
      body: "{}",
    });
    expect(badOriginPost.status).toBe(403);

    const crossSiteGet = await fetch(`${proxyOrigin}/__router__/cliproxy/v8/management/config`, {
      headers: {
        Cookie: cookie,
        Authorization: `Bearer ${csrfToken}`,
        Origin: proxyOrigin,
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(crossSiteGet.status).toBe(403);

    // 4. Cross-instance cookie reuse -> 401.
    const crossInstance = await fetch(`${proxyOrigin}/__router__/cliproxy-b/v8/management/config`, {
      headers: {
        Cookie: cookie,
        Authorization: `Bearer ${csrfToken}`,
        Origin: proxyOrigin,
        "Sec-Fetch-Site": "same-origin",
      },
    });
    expect(crossInstance.status).toBe(401);

    // 5. Disallowed upstream paths -> 404.
    for (const blockedPath of [
      "/__router__/cliproxy/v1/messages",
      "/__router__/cliproxy/v0/resource/plugins/cpa-key-billing/ui",
      "/__router__/cliproxy/v0/management/auth-files",
    ]) {
      const blocked = await fetch(`${proxyOrigin}${blockedPath}`, {
        headers: {
          Cookie: cookie,
          Authorization: `Bearer ${csrfToken}`,
          Origin: proxyOrigin,
          "Sec-Fetch-Site": "same-origin",
        },
      });
      expect(blocked.status, blockedPath).toBe(404);
    }

    // 6. Raw traversal / encoded slash / double-slash over the wire -> 400 (node:http sends raw path un-normalized).
    const rawPort = (proxyServer.address() as AddressInfo).port;
    const rawStatus = (rawPath: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: rawPort,
            method: "GET",
            path: rawPath,
            headers: {
              Cookie: cookie,
              Authorization: `Bearer ${csrfToken}`,
              Origin: proxyOrigin,
              "Sec-Fetch-Site": "same-origin",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end();
      });
    for (const badRawPath of [
      "/__router__/cliproxy/v8/management/%2e%2e/secret",
      "/__router__/cliproxy/v8/management/../secret",
      "/__router__/cliproxy/v8%2fmanagement/config",
      "/__router__/cliproxy//v8/management/config",
    ]) {
      expect(await rawStatus(badRawPath), badRawPath).toBe(400);
    }

    // 7. Upstream 302 redirect is refused (502), never followed.
    upstreamMode = "redirect";
    const redir = await fetch(`${proxyOrigin}/__router__/cliproxy/v8/management/config`, {
      headers: {
        Cookie: cookie,
        Authorization: `Bearer ${csrfToken}`,
        Origin: proxyOrigin,
        "Sec-Fetch-Site": "same-origin",
      },
    });
    expect(redir.status).toBe(502);
    expect(redir.headers.get("location")).toBeNull();
    upstreamMode = "ok";

    // 8. Sign-out revokes session immediately.
    const signout = await fetch(`${proxyOrigin}/__router__/cliproxy/signout`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: proxyOrigin, "Sec-Fetch-Site": "same-origin" },
    });
    expect(signout.status).toBe(204);

    const afterSignout = await fetch(`${proxyOrigin}/__router__/cliproxy/v8/management/config`, {
      headers: {
        Cookie: cookie,
        Authorization: `Bearer ${csrfToken}`,
        Origin: proxyOrigin,
        "Sec-Fetch-Site": "same-origin",
      },
    });
    expect(afterSignout.status).toBe(401);
  });
});

describe("router-panel P1 provider RPC protections, revocation & authoritative operator checks", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "router-panel-p1-"));
    setProvidersDbPathForTests(path.join(tmpDir, "providers.db"));
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function callProviderRpc(method: string, params: Record<string, unknown>, client: GatewayClient | null) {
    let result: { ok: boolean; payload?: unknown; error?: { code: string; message: string } } = { ok: false };
    await providersHandlers[method]({
      params,
      respond: (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => {
        result = { ok, payload, error };
      },
      context: {} as never,
      client,
      req: { type: "req", id: "req-p1", method },
      isWebchatConnect: () => false,
    });
    return result;
  }

  it("enforces authoritative operator-admin identity", () => {
    expect(isAuthoritativeRouterOperator(null)).toBe(false);
    expect(isAuthoritativeRouterOperator(makeAgentToolClient())).toBe(false);
    expect(isAuthoritativeRouterOperator(makeOperatorClient({ role: "node" }))).toBe(false);
    expect(isAuthoritativeRouterOperator(makeOperatorClient({ scopes: ["operator.read"] }))).toBe(false);
    expect(isAuthoritativeRouterOperator(makeOperatorClient())).toBe(true);
  });

  it("blocks general provider RPCs from writing meta.routerPanel, preserves it on routine edits, locks linked endpoints to operators, and revokes sessions on security changes", async () => {
    const trustedBase = "http://127.0.0.1:8317/v1";
    const trustedRoot = "http://127.0.0.1:8317";
    const linkedMeta = {
      customNote: "keep-me",
      routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID, pinnedSha256: FIXTURE_SHA256 },
    };
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: trustedBase,
        enabled: true,
        discovery: true,
        meta: linkedMeta,
      },
      "operator",
    );

    const operatorClient = makeOperatorClient();
    const agentClient = makeAgentToolClient();

    // 1. Neither operator nor non-operator may write server-owned meta.routerPanel via providers.set or providers.connect.
    const setInjectMeta = await callProviderRpc(
      "providers.set",
      {
        provider: {
          id: "cliproxy",
          type: "cliproxy",
          baseUrl: trustedBase,
          meta: { routerPanel: { managementKeyVaultItemId: "dummy-forged-item" } },
        },
      },
      operatorClient,
    );
    expect(setInjectMeta.ok).toBe(false);
    expect(setInjectMeta.error?.message).toContain("meta.routerPanel");

    const connectInjectMeta = await callProviderRpc(
      "providers.connect",
      {
        provider: {
          id: "cliproxy",
          type: "cliproxy",
          baseUrl: trustedBase,
          meta: { routerPanel: { managementKeyVaultItemId: "dummy-forged-item" } },
        },
        credentialRef: { source: "vault", provider: "player-one", id: "dummy-client-key" },
      },
      agentClient,
    );
    expect(connectInjectMeta.ok).toBe(false);
    expect(connectInjectMeta.error?.message).toContain("meta.routerPanel");

    // 2. Non-operator cannot redirect a linked router's trusted endpoint, disable it, or delete it.
    const nonOpRedirect = await callProviderRpc(
      "providers.set",
      {
        provider: {
          id: "cliproxy",
          type: "cliproxy",
          baseUrl: "http://127.0.0.1:9999/v1",
        },
      },
      agentClient,
    );
    expect(nonOpRedirect.ok).toBe(false);
    expect(getProvider("cliproxy")?.baseUrl).toBe(trustedBase);

    const nonOpConnectRedirect = await callProviderRpc(
      "providers.connect",
      {
        provider: {
          id: "cliproxy",
          type: "cliproxy",
          baseUrl: "http://127.0.0.1:9999/v1",
        },
        credentialRef: { source: "vault", provider: "player-one", id: "dummy-client-key" },
      },
      agentClient,
    );
    expect(nonOpConnectRedirect.ok).toBe(false);
    expect(getProvider("cliproxy")?.baseUrl).toBe(trustedBase);

    const nonOpDisable = await callProviderRpc("providers.setEnabled", { id: "cliproxy", enabled: false }, agentClient);
    expect(nonOpDisable.ok).toBe(false);
    expect(getProvider("cliproxy")?.enabled).toBe(true);

    const nonOpDelete = await callProviderRpc("providers.delete", { id: "cliproxy" }, agentClient);
    expect(nonOpDelete.ok).toBe(false);
    expect(getProvider("cliproxy")).toBeDefined();

    // 3. Routine edit preserves server-owned meta.routerPanel and keeps active session alive.
    const binding = { instanceId: "cliproxy", managementKeyVaultItemId: VAULT_ITEM_ID, upstreamRoot: trustedRoot };
    const { code } = mintRouterSigninCode(binding, 1_000);
    const redeemed = redeemRouterSigninCode(code, binding, 2_000);
    if (!redeemed) {
      throw new Error("expected redeemed session");
    }
    const cookieHeader = `__Host-p1_router_ui=${redeemed.sessionToken}`;

    const routineEdit = await callProviderRpc(
      "providers.set",
      {
        provider: {
          id: "cliproxy",
          type: "cliproxy",
          baseUrl: trustedBase,
          discovery: false,
          meta: { customNote: "updated-note" },
        },
      },
      operatorClient,
    );
    expect(routineEdit.ok).toBe(true);
    const afterRoutine = getProvider("cliproxy");
    expect(afterRoutine?.meta?.customNote).toBe("updated-note");
    expect(afterRoutine?.meta?.routerPanel).toEqual(linkedMeta.routerPanel);
    expect(resolveRouterSession(cookieHeader, binding, true, 3_000)).not.toBeNull();

    // 4. Operator disabling via providers.set revokes active sessions while preserving meta.routerPanel.
    const disableViaSet = await callProviderRpc(
      "providers.set",
      {
        provider: {
          id: "cliproxy",
          type: "cliproxy",
          baseUrl: trustedBase,
          enabled: false,
        },
      },
      operatorClient,
    );
    expect(disableViaSet.ok).toBe(true);
    expect(getProvider("cliproxy")?.enabled).toBe(false);
    expect(getProvider("cliproxy")?.meta?.routerPanel).toEqual(linkedMeta.routerPanel);
    expect(resolveRouterSession(cookieHeader, binding, true, 3_000)).toBeNull();

    // 5a. A raw spelling change that keeps the same router root (bare root -> /v1) preserves the linked key and pin.
    expect((await callProviderRpc("providers.setEnabled", { id: "cliproxy", enabled: true }, operatorClient)).ok).toBe(
      true,
    );
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: trustedRoot,
        enabled: true,
        discovery: true,
        meta: {
          customNote: "updated-note",
          routerPanel: {
            managementKeyVaultItemId: VAULT_ITEM_ID,
            pinnedSha256: FIXTURE_SHA256,
            nextAccountNumber: 4,
          },
        },
      },
      "operator",
    );
    const sameRootSet = await callProviderRpc(
      "providers.set",
      {
        provider: {
          id: "cliproxy",
          type: "cliproxy",
          baseUrl: trustedBase,
          meta: { customNote: "same-root-note" },
        },
      },
      operatorClient,
    );
    expect(sameRootSet.ok).toBe(true);
    expect(getProvider("cliproxy")?.meta).toEqual({
      customNote: "same-root-note",
      routerPanel: {
        managementKeyVaultItemId: VAULT_ITEM_ID,
        pinnedSha256: FIXTURE_SHA256,
        nextAccountNumber: 4,
      },
    });

    // 5b. Open a new session; operator endpoint change to a different root revokes it and unlinks the old management
    // key (G29) so the old router's key is never sent to the new address.
    const { code: code2 } = mintRouterSigninCode(binding, 4_000);
    const redeemed2 = redeemRouterSigninCode(code2, binding, 5_000);
    if (!redeemed2) {
      throw new Error("expected redeemed session 2");
    }
    const cookie2 = `__Host-p1_router_ui=${redeemed2.sessionToken}`;
    const moveEndpoint = await callProviderRpc(
      "providers.set",
      {
        provider: {
          id: "cliproxy",
          type: "cliproxy",
          baseUrl: "http://127.0.0.1:8318/v1",
          meta: { customNote: "moved-note" },
        },
      },
      operatorClient,
    );
    expect(moveEndpoint.ok).toBe(true);
    expect(getProvider("cliproxy")?.meta).toEqual({
      customNote: "moved-note",
      routerPanel: { nextAccountNumber: 4, namingConsentRevoked: true },
    });
    expect(resolveEnabledRouterTarget("cliproxy", getProvider)).toBeNull();
    expect(resolveRouterSession(cookie2, binding, true, 6_000)).toBeNull();
  });
});

describe("router-panel P2 Vault fail-closed & credential kind/provenance validation", () => {
  function makeVaultItem(
    overrides: Partial<Omit<VaultStoredItem, "metadata">> & { metadata?: Partial<VaultStoredItem["metadata"]> },
  ): VaultStoredItem {
    const { metadata: metaOverrides, ...rest } = overrides;
    return {
      id: "dummy-vault-item-1",
      accessMode: "operator-managed",
      creator: { principalType: "operator", principalId: "op" },
      status: "active",
      currentVersion: 1,
      materialFingerprint: "fp-1",
      policyEpoch: 1,
      createdAt: 1_000,
      updatedAt: 1_000,
      ...rest,
      metadata: {
        kind: "secret-text",
        exposure: "secure-only",
        title: "Dummy Router Management Key",
        tags: [],
        aliases: [],
        provenance: { sourceType: "provider-ui-capture", provider: "cliproxy", accountHint: "cliproxy:management" },
        ...metaOverrides,
      },
    };
  }

  function makeMockVaultService(item: VaultStoredItem, material?: Buffer | Error): VaultService {
    return {
      getManagedItem: async () => item,
      readManagedMaterialForValidation: async () => {
        if (material instanceof Error) {
          throw material;
        }
        return Buffer.from(material ?? "dummy-management-key-value");
      },
    } as unknown as VaultService;
  }

  it("accepts active permanent secret-text/api-key/password items with allowed operator provenance", async () => {
    for (const kind of ["secret-text", "api-key", "password"] as const) {
      const res = await validateRouterManagementKeyVaultItem("dummy-vault-item-1", {
        getService: async () => makeMockVaultService(makeVaultItem({ metadata: { kind } })),
      });
      expect(res.ok, kind).toBe(true);
    }
    const manualRes = await validateRouterManagementKeyVaultItem("dummy-vault-item-1", {
      getService: async () =>
        makeMockVaultService(makeVaultItem({ metadata: { provenance: { sourceType: "operator-ui" } } })),
    });
    expect(manualRes.ok).toBe(true);
  });

  it("rejects unsupported kinds, temporary items, legacy-exposed, prompt captures, inference keys, other providers, and disallowed sourceTypes", async () => {
    const rejectedCases: Array<{ label: string; item: VaultStoredItem; expectedCode: string }> = [
      {
        label: "oauth-bundle kind",
        item: makeVaultItem({ metadata: { kind: "oauth-bundle" } }),
        expectedCode: "unsupported_kind",
      },
      {
        label: "credential-bundle kind",
        item: makeVaultItem({ metadata: { kind: "credential-bundle" } }),
        expectedCode: "unsupported_kind",
      },
      {
        label: "private-key kind",
        item: makeVaultItem({ metadata: { kind: "private-key" } }),
        expectedCode: "unsupported_kind",
      },
      {
        label: "certificate kind",
        item: makeVaultItem({ metadata: { kind: "certificate" } }),
        expectedCode: "unsupported_kind",
      },
      {
        label: "secure-note kind",
        item: makeVaultItem({ metadata: { kind: "secure-note" } }),
        expectedCode: "unsupported_kind",
      },
      {
        label: "temporary expiring item",
        item: makeVaultItem({ expiresAt: 9_999_999 }),
        expectedCode: "unsafe_provenance",
      },
      {
        label: "legacy-exposed explicit",
        item: makeVaultItem({ metadata: { exposure: "legacy-exposed" } }),
        expectedCode: "unsafe_provenance",
      },
      {
        label: "implicit env import",
        item: makeVaultItem({ metadata: { exposure: undefined, provenance: { sourceType: "process-env" } } }),
        expectedCode: "unsafe_provenance",
      },
      {
        label: "user-prompt capture",
        item: makeVaultItem({ metadata: { provenance: { sourceType: "user-prompt" } } }),
        expectedCode: "unsafe_provenance",
      },
      {
        label: "provider inference key (provider-connect)",
        item: makeVaultItem({
          metadata: {
            kind: "api-key",
            provenance: { sourceType: "provider-connect", provider: "cliproxy", consumers: ["provider:cliproxy"] },
          },
        }),
        expectedCode: "unsafe_provenance",
      },
      {
        label: "provider consumer binding",
        item: makeVaultItem({
          metadata: {
            kind: "secret-text",
            provenance: { sourceType: "operator-ui", consumers: ["provider:cliproxy"] },
          },
        }),
        expectedCode: "unsafe_provenance",
      },
      {
        label: "known other provider",
        item: makeVaultItem({ metadata: { provenance: { sourceType: "operator-ui", provider: "openai" } } }),
        expectedCode: "unsafe_provenance",
      },
      {
        label: "custom other provider",
        item: makeVaultItem({ metadata: { provenance: { sourceType: "operator-ui", provider: "custom-corp" } } }),
        expectedCode: "unsafe_provenance",
      },
      {
        label: "agent-import provenance",
        item: makeVaultItem({ metadata: { provenance: { sourceType: "agent-import" } } }),
        expectedCode: "unsafe_provenance",
      },
    ];

    for (const tc of rejectedCases) {
      const res = await validateRouterManagementKeyVaultItem("dummy-vault-item-1", {
        getService: async () => makeMockVaultService(tc.item),
      });
      expect(res.ok, tc.label).toBe(false);
      if (!res.ok) {
        expect(res.code, tc.label).toBe(tc.expectedCode);
      }
    }
  });

  it("links an owner-held item from a trusted agent (any provenance, this project only), and reads a linked one", async () => {
    const agentImport = makeVaultItem({
      projectId: "project-a",
      metadata: { provenance: { sourceType: "agent-import", consumers: ["main"] } },
    });
    const service = async () => makeMockVaultService(agentImport);
    // The operator's own link keeps its provenance rule.
    const byOperator = await validateRouterManagementKeyVaultItem("dummy-vault-item-1", { getService: service });
    expect(byOperator.ok).toBe(false);
    // A trusted agent's link, after its confirm, takes the owner's import in the chat's own project...
    const ownerHeld = await validateRouterManagementKeyVaultItem(
      "dummy-vault-item-1",
      { getService: service },
      { mode: "owner-held", projectId: "project-a", noProjectId: "project-default" },
    );
    expect(ownerHeld).toMatchObject({
      ok: true,
      item: { id: "dummy-vault-item-1" },
      facts: {
        projectId: "project-a",
        kind: "secret-text",
        sourceType: "agent-import",
        version: 1,
        materialFingerprint: "fp-1",
      },
    });
    // ...but never another project's item.
    const otherProject = await validateRouterManagementKeyVaultItem(
      "dummy-vault-item-1",
      { getService: service },
      { mode: "owner-held", projectId: "project-b", noProjectId: "project-default" },
    );
    expect(otherProject).toMatchObject({ ok: false, code: "unsafe_provenance" });
    // Once linked, the panel and the usage read take it.
    const read = await readRouterManagementKeySecret("dummy-vault-item-1", { getService: service });
    expect(read.ok).toBe(true);

    // The operator's own permanent secret-field capture is their key: owner-held and linked take it (review-750 P1-2),
    // and the operator's Accounts link keeps its own source list.
    const capture = makeVaultItem({ projectId: "project-a", metadata: { provenance: { sourceType: "user-prompt" } } });
    const captureService = async () => makeMockVaultService(capture);
    await expect(
      validateRouterManagementKeyVaultItem(
        "dummy-vault-item-1",
        { getService: captureService },
        { mode: "owner-held", projectId: "project-a", noProjectId: "project-default" },
      ),
    ).resolves.toMatchObject({ ok: true, facts: { sourceType: "user-prompt" } });
    await expect(
      validateRouterManagementKeyVaultItem("dummy-vault-item-1", { getService: captureService }, { mode: "linked" }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      readRouterManagementKeySecret("dummy-vault-item-1", { getService: captureService }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      validateRouterManagementKeyVaultItem("dummy-vault-item-1", { getService: captureService }),
    ).resolves.toMatchObject({ ok: false, code: "unsafe_provenance" });

    // What every mode still refuses: another project's capture, an expiring capture, an inference key, an expiring or
    // legacy-exposed item.
    await expect(
      validateRouterManagementKeyVaultItem(
        "dummy-vault-item-1",
        { getService: captureService },
        { mode: "owner-held", projectId: "project-b", noProjectId: "project-default" },
      ),
    ).resolves.toMatchObject({ ok: false, code: "unsafe_provenance" });
    for (const [label, item] of [
      [
        "expiring user-prompt",
        makeVaultItem({
          projectId: "project-a",
          expiresAt: 9_999_999,
          metadata: { provenance: { sourceType: "user-prompt" } },
        }),
      ],
      [
        "legacy-exposed user-prompt",
        makeVaultItem({
          projectId: "project-a",
          metadata: { exposure: "legacy-exposed", provenance: { sourceType: "user-prompt" } },
        }),
      ],
      [
        "inference key",
        makeVaultItem({
          projectId: "project-a",
          metadata: { provenance: { sourceType: "agent-import", consumers: ["provider:cliproxy"] } },
        }),
      ],
      ["expiring", makeVaultItem({ projectId: "project-a", expiresAt: 9_999_999 })],
      ["legacy-exposed", makeVaultItem({ projectId: "project-a", metadata: { exposure: "legacy-exposed" } })],
      [
        "named for another provider",
        makeVaultItem({
          projectId: "project-a",
          metadata: { provenance: { sourceType: "agent-import", provider: "openai" } },
        }),
      ],
    ] as const) {
      for (const check of [
        { mode: "owner-held", projectId: "project-a", noProjectId: "project-default" },
        { mode: "linked" },
      ] as const) {
        const res = await validateRouterManagementKeyVaultItem(
          "dummy-vault-item-1",
          { getService: async () => makeMockVaultService(item) },
          check,
        );
        expect(res.ok, `${label} ${check.mode}`).toBe(false);
      }
    }
  });

  it("checks a linked key as linked for the panel's status, and the operator's new link by operator rules", async () => {
    const checks: unknown[] = [];
    const handlers = createRouterPanelRpcHandlers({
      resolveRouterOrigin: () => "https://router.example",
      getProvider: (id) =>
        id === "cliproxy"
          ? {
              id: "cliproxy",
              type: "cliproxy",
              baseUrl: "http://127.0.0.1:8317/v1",
              enabled: true,
              discovery: true,
              position: 0,
              meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID } },
            }
          : undefined,
      upsertProvider: () => {},
      validateVaultItem: async (itemId, check) => {
        checks.push(check);
        return { ok: true, item: { id: itemId, name: "key" } };
      },
    });
    const respond = () => {};
    await handlers["routers.panel.status"]({
      params: { instanceId: "cliproxy" },
      respond,
      client: makeOperatorClient(),
    } as never);
    await handlers["routers.panel.setManagementKey"]({
      params: { instanceId: "cliproxy", vaultItemId: "other-item" },
      respond,
      client: makeOperatorClient(),
    } as never);
    expect(checks[0]).toEqual({ mode: "linked" });
    expect(checks).toContainEqual({ mode: "operator-link" });
  });

  it("fails closed without throwing when Vault is locked or unavailable across validate, read, RPC, and HTTP proxy", async () => {
    const lockedErr = new Error("Vault is locked");
    lockedErr.name = "VaultLockedError";

    // 1. Locked on getService / getManagedItem.
    const lockedValidate = await validateRouterManagementKeyVaultItem("dummy-vault-item-1", {
      getService: async () => {
        throw lockedErr;
      },
    });
    expect(lockedValidate.ok).toBe(false);
    if (!lockedValidate.ok) {
      expect(lockedValidate.code).toBe("locked");
    }

    // 2. Locked during readManagedMaterialForValidation (item metadata loaded, material locked).
    const lockedRead = await readRouterManagementKeySecret("dummy-vault-item-1", {
      getService: async () => makeMockVaultService(makeVaultItem({}), lockedErr),
    });
    expect(lockedRead.ok).toBe(false);
    if (!lockedRead.ok) {
      expect(lockedRead.code).toBe("locked");
    }

    // 3. RPC surfaces vault_unavailable while preserving managementKeyLinked and returning UNAVAILABLE on signin.
    const handlers = createRouterPanelRpcHandlers({
      resolveRouterOrigin: () => "https://router.example",
      getProvider: (id) =>
        id === "cliproxy"
          ? {
              id: "cliproxy",
              type: "cliproxy",
              baseUrl: "http://127.0.0.1:8317/v1",
              enabled: true,
              discovery: true,
              position: 0,
              meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID } },
            }
          : undefined,
      validateVaultItem: async () => ({ ok: false, code: "locked", message: "Vault is locked." }),
    });
    let statusRes: { ok: boolean; payload?: RouterPanelStatusResponse } = { ok: false };
    await handlers["routers.panel.status"]({
      params: { instanceId: "cliproxy" },
      respond: (ok: boolean, payload?: RouterPanelStatusResponse) => {
        statusRes = { ok, payload };
      },
      client: makeOperatorClient(),
      req: { type: "req", id: "1", method: "routers.panel.status" },
    } as never);
    expect(statusRes.ok).toBe(true);
    expect(statusRes.payload?.ready).toBe(false);
    expect(statusRes.payload?.managementKeyLinked).toBe(true);
    expect(statusRes.payload?.reason).toBe("vault_unavailable");

    let signinRes: { ok: boolean; error?: { code: string; message: string } } = { ok: false };
    await handlers["routers.panel.signin"]({
      params: { instanceId: "cliproxy" },
      respond: (ok: boolean, _payload?: unknown, error?: { code: string; message: string }) => {
        signinRes = { ok, error };
      },
      client: makeOperatorClient(),
      req: { type: "req", id: "2", method: "routers.panel.signin" },
    } as never);
    expect(signinRes.ok).toBe(false);
    expect(signinRes.error?.code).toBe("UNAVAILABLE");

    // 4. HTTP proxy returns clean 503 when Vault is locked or throws.
    let srvOrigin = "";
    const handler = createRouterPanelHttpHandler({
      resolveRouterOrigin: () => srvOrigin,
      getProvider: (id) =>
        id === "cliproxy"
          ? {
              id: "cliproxy",
              type: "cliproxy",
              baseUrl: "http://127.0.0.1:8317/v1",
              enabled: true,
              discovery: true,
              position: 0,
              meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID, pinnedSha256: FIXTURE_SHA256 } },
            }
          : undefined,
      readManagementKey: async () => ({ ok: false, code: "locked", message: "Vault is locked." }),
    });
    const srv = createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    srvOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      const binding = {
        instanceId: "cliproxy",
        managementKeyVaultItemId: VAULT_ITEM_ID,
        upstreamRoot: "http://127.0.0.1:8317",
      };
      const { code } = mintRouterSigninCode(binding);
      const redeemed = redeemRouterSigninCode(code, binding);
      if (!redeemed) {
        throw new Error("expected redeemed session");
      }
      const res = await fetch(`${srvOrigin}/__router__/cliproxy/v8/management/config`, {
        headers: {
          Cookie: `p1_router_ui=${redeemed.sessionToken}`,
          Authorization: `Bearer ${redeemed.csrfToken}`,
          Origin: srvOrigin,
          "Sec-Fetch-Site": "same-origin",
        },
      });
      expect(res.status).toBe(503);
      expect(await res.text()).toContain("Vault is locked");
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("refuses empty, whitespace, and placeholder management keys at link time, Vault read, and HTTP proxy before any upstream call", async () => {
    // 1. Link-time validation (operator-link and owner-held) refuses blank and placeholder Vault items up front,
    // while linked-mode status checks remain metadata-only.
    for (const blank of ["", "   ", "\t\r\n"]) {
      const opLink = await validateRouterManagementKeyVaultItem("dummy-vault-item-1", {
        getService: async () => makeMockVaultService(makeVaultItem({}), Buffer.from(blank, "utf8")),
      });
      expect(opLink, `operator-link ${JSON.stringify(blank)}`).toEqual({
        ok: false,
        code: "empty",
        message: "Router management key is empty: relink it on Accounts & Pools",
      });

      const ownerLink = await validateRouterManagementKeyVaultItem(
        "dummy-vault-item-1",
        {
          getService: async () =>
            makeMockVaultService(makeVaultItem({ projectId: "project-a" }), Buffer.from(blank, "utf8")),
        },
        { mode: "owner-held", projectId: "project-a", noProjectId: "project-default" },
      );
      expect(ownerLink, `owner-held ${JSON.stringify(blank)}`).toEqual({
        ok: false,
        code: "empty",
        message: "Router management key is empty: relink it on Accounts & Pools",
      });

      const read = await readRouterManagementKeySecret("dummy-vault-item-1", {
        getService: async () => makeMockVaultService(makeVaultItem({}), Buffer.from(blank, "utf8")),
      });
      expect(read, `read ${JSON.stringify(blank)}`).toEqual({
        ok: false,
        code: "empty",
        message: "Router management key is empty: relink it on Accounts & Pools",
      });
    }

    for (const placeholder of ["undefined", "null", "${MANAGEMENT_KEY}", "vault:item-1"]) {
      const opLink = await validateRouterManagementKeyVaultItem("dummy-vault-item-1", {
        getService: async () => makeMockVaultService(makeVaultItem({}), Buffer.from(placeholder, "utf8")),
      });
      expect(opLink, `operator-link ${placeholder}`).toEqual({
        ok: false,
        code: "placeholder",
        message: "Router management key looks like an unresolved placeholder: relink it on Accounts & Pools",
      });

      const read = await readRouterManagementKeySecret("dummy-vault-item-1", {
        getService: async () => makeMockVaultService(makeVaultItem({}), Buffer.from(placeholder, "utf8")),
      });
      expect(read, `read ${placeholder}`).toEqual({
        ok: false,
        code: "placeholder",
        message: "Router management key looks like an unresolved placeholder: relink it on Accounts & Pools",
      });
    }

    const materialReadSpy = vi.fn(async () => Buffer.from("", "utf8"));
    const linkedMetaOnly = await validateRouterManagementKeyVaultItem(
      "dummy-vault-item-1",
      {
        getService: async () =>
          ({
            getManagedItem: async () => makeVaultItem({}),
            readManagedMaterialForValidation: materialReadSpy,
          }) as unknown as VaultService,
      },
      { mode: "linked" },
    );
    expect(linkedMetaOnly.ok).toBe(true);
    expect(materialReadSpy).not.toHaveBeenCalled();

    // 2. HTTP proxy refuses empty/whitespace/placeholder secrets returned by readManagementKey with 503 and 0 fetch calls.
    const cases = [
      {
        label: "empty secret",
        result: { ok: true as const, secret: "" },
        expectedBody: "Router management key is empty: relink it on Accounts & Pools.",
      },
      {
        label: "spaces secret",
        result: { ok: true as const, secret: "   " },
        expectedBody: "Router management key is empty: relink it on Accounts & Pools.",
      },
      {
        label: "tab/newline secret",
        result: { ok: true as const, secret: "\t\r\n" },
        expectedBody: "Router management key is empty: relink it on Accounts & Pools.",
      },
      {
        label: "vault empty code",
        result: {
          ok: false as const,
          code: "empty" as const,
          message: "Router management key is empty: relink it on Accounts & Pools",
        },
        expectedBody: "Router management key is empty: relink it on Accounts & Pools.",
      },
      {
        label: "placeholder undefined secret",
        result: { ok: true as const, secret: "undefined" },
        expectedBody: "Router management key looks like an unresolved placeholder: relink it on Accounts & Pools.",
      },
      {
        label: "placeholder vault ref secret",
        result: { ok: true as const, secret: "vault:item-1" }, // secret-scan-ok: inert placeholder fixture
        expectedBody: "Router management key looks like an unresolved placeholder: relink it on Accounts & Pools.",
      },
      {
        label: "placeholder template secret",
        result: { ok: true as const, secret: "${MANAGEMENT_KEY}" },
        expectedBody: "Router management key looks like an unresolved placeholder: relink it on Accounts & Pools.",
      },
      {
        label: "vault placeholder code",
        result: {
          ok: false as const,
          code: "placeholder" as const,
          message: "Router management key looks like an unresolved placeholder: relink it on Accounts & Pools",
        },
        expectedBody: "Router management key looks like an unresolved placeholder: relink it on Accounts & Pools.",
      },
    ];
    for (const tc of cases) {
      let srvOrigin = "";
      const upstreamFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
      const handler = createRouterPanelHttpHandler({
        resolveRouterOrigin: () => srvOrigin,
        getProvider: (id) =>
          id === "cliproxy"
            ? {
                id: "cliproxy",
                type: "cliproxy",
                baseUrl: "http://127.0.0.1:8317/v1",
                enabled: true,
                discovery: true,
                position: 0,
                meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID, pinnedSha256: FIXTURE_SHA256 } },
              }
            : undefined,
        readManagementKey: async () => tc.result,
        fetchImpl: upstreamFetch as unknown as typeof fetch,
      });
      const srv = createServer((req, res) => {
        void handler(req, res);
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
      srvOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      try {
        const binding = {
          instanceId: "cliproxy",
          managementKeyVaultItemId: VAULT_ITEM_ID,
          upstreamRoot: "http://127.0.0.1:8317",
        };
        const { code } = mintRouterSigninCode(binding);
        const redeemed = redeemRouterSigninCode(code, binding);
        if (!redeemed) {
          throw new Error("expected redeemed session");
        }
        const res = await fetch(`${srvOrigin}/__router__/cliproxy/v8/management/config`, {
          headers: {
            Cookie: `p1_router_ui=${redeemed.sessionToken}`,
            Authorization: `Bearer ${redeemed.csrfToken}`,
            Origin: srvOrigin,
            "Sec-Fetch-Site": "same-origin",
          },
        });
        expect(res.status, tc.label).toBe(503);
        expect(await res.text(), tc.label).toBe(tc.expectedBody);
        expect(upstreamFetch, tc.label).not.toHaveBeenCalled();
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  });
});

describe("routers.panel.sync RPC & post-write proxy sync (T-1203)", () => {
  afterEach(() => {
    resetRouterPanelWriteSyncForTests();
  });

  it("enforces operator-only access, validates router state, and runs forced sync on routers.panel.sync", async () => {
    const synced: string[] = [];
    const stored: Record<string, ProviderRecord> = {
      cliproxy: {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        enabled: true,
        discovery: true,
        position: 0,
      },
      "cliproxy-off": {
        id: "cliproxy-off",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        enabled: false,
        discovery: true,
        position: 1,
      },
      "cliproxy-no-url": {
        id: "cliproxy-no-url",
        type: "cliproxy",
        enabled: true,
        discovery: true,
        position: 2,
      },
      openai: {
        id: "openai",
        type: "openai",
        enabled: true,
        discovery: false,
        position: 3,
      },
    };
    let nextReadOutcome: "ok" | "failed" = "ok";
    const handlers = createRouterPanelRpcHandlers({
      resolveRouterOrigin: () => "https://mai-router.1p-ugc.example",
      getProvider: (id) => stored[id],
      syncRouter: async (provider) => {
        synced.push(provider);
        return { read: nextReadOutcome };
      },
    });
    const call = async (params: unknown, client: GatewayClient | null = makeOperatorClient()) => {
      let result: { ok: boolean; payload?: unknown; error?: { code: string; message: string } } = { ok: false };
      await handlers["routers.panel.sync"]({
        params: (params ?? {}) as Record<string, unknown>,
        respond: (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => {
          result = { ok, payload, error };
        },
        client,
        req: { type: "req", id: "1", method: "routers.panel.sync" },
      } as never);
      return result;
    };

    const fromAgent = await call({ instanceId: "cliproxy" }, makeAgentToolClient());
    expect(fromAgent.ok).toBe(false);
    expect(fromAgent.error?.message).toContain("operator-only");

    const invalidId = await call({ instanceId: "../bad" });
    expect(invalidId.ok).toBe(false);

    const nonRouter = await call({ instanceId: "openai" });
    expect(nonRouter.ok).toBe(false);

    const disabled = await call({ instanceId: "cliproxy-off" });
    expect(disabled.ok).toBe(false);

    const noUrl = await call({ instanceId: "cliproxy-no-url" });
    expect(noUrl.ok).toBe(false);

    expect(synced).toEqual([]);

    const okRes = await call({ instanceId: "cliproxy" });
    expect(okRes.ok).toBe(true);
    expect(synced).toEqual(["cliproxy"]);
    expect(okRes.payload).toMatchObject({
      ok: true,
      instanceId: "cliproxy",
      read: "ok",
      status: { instanceId: "cliproxy", supported: true, enabled: true, hasBaseUrl: true },
    });

    // When the management read failed or was held, routers.panel.sync reports read: "failed" honestly.
    nextReadOutcome = "failed";
    const failedReadRes = await call({ instanceId: "cliproxy" });
    expect(failedReadRes.ok).toBe(true);
    expect(failedReadRes.payload).toMatchObject({
      ok: true,
      instanceId: "cliproxy",
      read: "failed",
    });
  });

  it("debounces post-write forced syncs after 2xx non-GET management calls, dedupes in-flight bursts, and ignores GET or non-2xx", async () => {
    let srvOrigin = "";
    let activeSyncs = 0;
    let maxConcurrentSyncs = 0;
    const gate: { release: (() => void) | null } = { release: null };
    const syncCalls: string[] = [];

    const upstreamFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/fail")) {
        return new Response(JSON.stringify({ error: "bad request" }), { status: 400 });
      }
      if (init?.method === "GET") {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    });

    const handler = createRouterPanelHttpHandler({
      resolveRouterOrigin: () => srvOrigin,
      getProvider: (id) =>
        id === "cliproxy"
          ? {
              id: "cliproxy",
              type: "cliproxy",
              baseUrl: "http://127.0.0.1:8317/v1",
              enabled: true,
              discovery: true,
              position: 0,
              meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID, pinnedSha256: FIXTURE_SHA256 } },
            }
          : undefined,
      readManagementKey: async () => ({ ok: true as const, secret: "mgmt-secret-fixture" }), // secret-scan-ok
      fetchImpl: upstreamFetch as unknown as typeof fetch,
      writeSyncDebounceMs: 30,
      syncRouter: async (instanceId) => {
        activeSyncs += 1;
        maxConcurrentSyncs = Math.max(maxConcurrentSyncs, activeSyncs);
        syncCalls.push(instanceId);
        try {
          if (syncCalls.length === 1) {
            await new Promise<void>((resolve) => {
              gate.release = resolve;
            });
          }
        } finally {
          activeSyncs -= 1;
        }
      },
    });

    const srv = createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    srvOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      const binding = {
        instanceId: "cliproxy",
        managementKeyVaultItemId: VAULT_ITEM_ID,
        upstreamRoot: "http://127.0.0.1:8317",
      };
      const { code } = mintRouterSigninCode(binding);
      const redeemed = redeemRouterSigninCode(code, binding);
      if (!redeemed) {
        throw new Error("expected redeemed session");
      }
      const headers = {
        Cookie: `p1_router_ui=${redeemed.sessionToken}`,
        Authorization: `Bearer ${redeemed.csrfToken}`,
        Origin: srvOrigin,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      };

      // 1. GET and failed POST never trigger a sync.
      const getRes = await fetch(`${srvOrigin}/__router__/cliproxy/v8/management/auth-files`, {
        method: "GET",
        headers,
      });
      expect(getRes.status).toBe(200);
      const badPost = await fetch(`${srvOrigin}/__router__/cliproxy/v8/management/fail`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      expect(badPost.status).toBe(400);
      await new Promise((r) => setTimeout(r, 60));
      expect(syncCalls).toEqual([]);

      // 2. Burst of 3 writes collapses into ONE sync after the debounce window.
      for (const req of [
        { method: "POST", path: "/v8/management/oauth-callback" },
        { method: "PATCH", path: "/v8/management/auth-files/fields" },
        { method: "POST", path: "/v8/management/auth-files" },
      ]) {
        const res = await fetch(`${srvOrigin}/__router__/cliproxy${req.path}`, {
          method: req.method,
          headers,
          body: JSON.stringify({ provider: "antigravity" }),
        });
        expect(res.status).toBe(200);
      }
      await vi.waitFor(() => expect(syncCalls).toEqual(["cliproxy"]));

      // 3. Another burst arriving WHILE the first sync is still in flight never overlaps; it runs ONE trailing sync.
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${srvOrigin}/__router__/cliproxy/v8/management/auth-files`, {
          method: "DELETE",
          headers,
        });
        expect(res.status).toBe(200);
      }
      await new Promise((r) => setTimeout(r, 60));
      expect(syncCalls).toEqual(["cliproxy"]);
      expect(maxConcurrentSyncs).toBe(1);

      gate.release?.();
      await vi.waitFor(() => expect(syncCalls).toEqual(["cliproxy", "cliproxy"]));
      expect(maxConcurrentSyncs).toBe(1);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("triggers one debounced forced sync per state when GET /v8/management/oauth/status?state=... completes with status ok, ignoring wait/error/stateless polls", async () => {
    let srvOrigin = "";
    const syncCalls: string[] = [];
    const statusByState: Record<string, { status: number; body: Record<string, unknown> }> = {
      "state-wait": { status: 200, body: { status: "wait" } },
      "state-error": { status: 200, body: { status: "error", error: "OAuth flow timed out" } },
      "state-ok-1": { status: 200, body: { status: "ok" } },
      "state-ok-2": { status: 200, body: { status: "ok" } },
      "state-500": { status: 500, body: { status: "ok" } },
    };

    const upstreamFetch = vi.fn(async (input: string | URL | Request) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(rawUrl);
      const state = parsed.searchParams.get("state");
      if (!state) {
        // CLIProxyAPI v8.0.52 returns 200 {"status":"ok"} when state is empty; Arc must NOT sync on stateless polls.
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const entry = statusByState[state] ?? { status: 200, body: { status: "wait" } };
      return new Response(JSON.stringify(entry.body), {
        status: entry.status,
        headers: { "Content-Type": "application/json" },
      });
    });

    const handler = createRouterPanelHttpHandler({
      resolveRouterOrigin: () => srvOrigin,
      getProvider: (id) =>
        id === "cliproxy"
          ? {
              id: "cliproxy",
              type: "cliproxy",
              baseUrl: "http://127.0.0.1:8317/v1",
              enabled: true,
              discovery: true,
              position: 0,
              meta: { routerPanel: { managementKeyVaultItemId: VAULT_ITEM_ID, pinnedSha256: FIXTURE_SHA256 } },
            }
          : undefined,
      readManagementKey: async () => ({ ok: true as const, secret: "mgmt-secret-fixture" }), // secret-scan-ok
      fetchImpl: upstreamFetch as unknown as typeof fetch,
      writeSyncDebounceMs: 25,
      syncRouter: async (instanceId) => {
        syncCalls.push(instanceId);
      },
    });

    const srv = createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    srvOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      const binding = {
        instanceId: "cliproxy",
        managementKeyVaultItemId: VAULT_ITEM_ID,
        upstreamRoot: "http://127.0.0.1:8317",
      };
      const { code } = mintRouterSigninCode(binding);
      const redeemed = redeemRouterSigninCode(code, binding);
      if (!redeemed) {
        throw new Error("expected redeemed session");
      }
      const headers = {
        Cookie: `p1_router_ui=${redeemed.sessionToken}`,
        Authorization: `Bearer ${redeemed.csrfToken}`,
        Origin: srvOrigin,
        "Sec-Fetch-Site": "same-origin",
      };

      // 1. Wait, error, non-2xx, and stateless oauth/status polls never trigger a sync.
      for (const query of ["", "?state=%20", "?state=state-wait", "?state=state-error", "?state=state-500"]) {
        await fetch(`${srvOrigin}/__router__/cliproxy/v8/management/oauth/status${query}`, { headers });
      }
      await new Promise((r) => setTimeout(r, 60));
      expect(syncCalls).toEqual([]);

      // 2. Completing OAuth for state-ok-1 triggers ONE forced sync; repeated polls of the same state dedupe.
      const ok1 = await fetch(`${srvOrigin}/__router__/cliproxy/v8/management/oauth/status?state=state-ok-1`, {
        headers,
      });
      expect(ok1.status).toBe(200);
      await vi.waitFor(() => expect(syncCalls).toEqual(["cliproxy"]));

      const ok1Repeat = await fetch(`${srvOrigin}/__router__/cliproxy/v8/management/oauth/status?state=state-ok-1`, {
        headers,
      });
      expect(ok1Repeat.status).toBe(200);
      await new Promise((r) => setTimeout(r, 60));
      expect(syncCalls).toEqual(["cliproxy"]);

      // 3. Completing a second distinct OAuth session triggers another sync.
      const ok2 = await fetch(`${srvOrigin}/__router__/cliproxy/v8/management/oauth/status?state=state-ok-2`, {
        headers,
      });
      expect(ok2.status).toBe(200);
      await vi.waitFor(() => expect(syncCalls).toEqual(["cliproxy", "cliproxy"]));
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
