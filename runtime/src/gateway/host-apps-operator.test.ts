import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";

// Operator-only host-apps calls (T-992c9b4b8aec): every call checks at call time that its caller is the `api` the
// plugin registry built for an operator extension. An ordinary plugin's api, or an object built by hand, is refused
// `operator_only`, and nothing behind the call runs. One guard test per call, through the SDK and the bridge directly.
// The guard is against mistakes, not a security boundary: every plugin shares the gateway's process (Arc lead, 7 Dec).

const calls = vi.hoisted(() => ({ list: [] as string[] }));
const going = vi.hoisted(() => ({ profiles: [] as string[], noAccountLeft: false }));
// host-site's registry answers in its own terms; a test sets what it answers next (default: done).
const hostSite = vi.hoisted(() => ({
  ensure: undefined as object | undefined,
  remove: undefined as object | undefined,
}));

vi.mock("../agents/tools/host-site.js", () => ({
  ensureOperatorHostApp: async (pluginId: string, spec: { id: string }) => {
    calls.list.push(`ensure ${pluginId} ${spec.id}`);
    return hostSite.ensure ?? { id: spec.id, created: true, changed: false };
  },
  removeOperatorHostApp: async (pluginId: string, id: string) => {
    calls.list.push(`remove ${pluginId} ${id}`);
    return hostSite.remove ?? { removed: true };
  },
}));
vi.mock("../agents/tools/providers-connect-router.js", () => ({
  executeConnectRouterAsOperator: async (pluginId: string) => {
    calls.list.push(`connect ${pluginId}`);
    return { ok: false, code: "refused", message: "test" };
  },
}));
vi.mock("../vault/operator-secrets.js", () => ({
  generateOperatorSecret: async (pluginId: string) => {
    calls.list.push(`generate ${pluginId}`);
    return { ok: true, created: false, ref: { source: "vault", provider: "player-one", id: "item-1" } };
  },
  deleteOperatorSecret: async (pluginId: string) => {
    calls.list.push(`delete-secret ${pluginId}`);
    return { ok: true, removed: false };
  },
  isOperatorSecretOwnedBy: async (pluginId: string, itemId: string) =>
    pluginId === "player-one-cloud" && itemId === "mgmt-made-by-extension",
}));
vi.mock("./server-methods/providers.js", () => ({
  removeProviderAfterGates: async () => {
    calls.list.push("remove-provider");
    return { ok: true, removedProfiles: [], removedVaultItems: [], vaultCleanupPending: false };
  },
}));
vi.mock("./server-methods/disconnect-references.js", () => ({
  disconnectGate: async () => {
    calls.list.push("gate");
    return { go: true };
  },
  providerRemovalProfiles: () => going.profiles,
  leavesNoAccount: () => going.noAccountLeft,
  removalLeavesEmpty: async () => ({ pools: [], authOrder: [], unread: [] }),
  removalLeavesEmptyRefusal: () => undefined,
}));
vi.mock("../agents/providers/store.js", () => ({
  getProvider: (id: string) => {
    calls.list.push(`get-provider ${id}`);
    return {
      id,
      type: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
      enabled: true,
      discovery: true,
      position: 0,
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-made-by-extension" } },
    };
  },
}));

const { createHostAppsOperatorBridge, disconnectRouterAsOperatorFor } = await import("./host-apps-operator.js");
const { clearPlatformCallerCheckerForTest, getPlatformCallerChecker } = await import("./platform-caller.js");
const { getHostAppsOperatorBridge, registerHostAppsOperatorBridge } = await import("../plugins/host-apps-bridge.js");
const sdk = await import("../plugin-sdk/host-apps.js");
const { createPluginRegistry } = await import("../plugins/registry.js");
type PluginRecord = import("../plugins/registry.js").PluginRecord;
type PluginRuntime = import("../plugins/runtime/types.js").PluginRuntime;

function record(overrides: Partial<PluginRecord>): PluginRecord {
  return {
    id: "player-one-cloud",
    name: "Player One Cloud",
    source: "/etc/1p/extensions/player-one-cloud/index.mjs",
    rootDir: "/etc/1p/extensions/player-one-cloud",
    origin: "config",
    enabled: true,
    status: "loaded",
    toolNames: [],
    hookNames: [],
    channelIds: [],
    providerIds: [],
    speechProviderIds: [],
    mediaUnderstandingProviderIds: [],
    imageGenerationProviderIds: [],
    webSearchProviderIds: [],
    gatewayMethods: [],
    cliCommands: [],
    services: [],
    commands: [],
    httpRoutes: 0,
    hookCount: 0,
    configSchema: true,
    ...overrides,
  };
}

function apis() {
  const { createApi } = createPluginRegistry({
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    runtime: {} as PluginRuntime,
    suppressGlobalCommands: true,
  });
  const config = {} as PlayerOneConfig;
  return {
    operator: createApi(record({ operatorExtension: true }), { config }),
    // An ordinary plugin, even one that names itself after the operator extension.
    ordinary: createApi(record({ origin: "workspace", operatorExtension: undefined }), { config }),
    // An object built by hand to look like the operator extension's api.
    forged: { id: "player-one-cloud", name: "Player One Cloud", operatorExtension: true },
  };
}

const REF = { source: "vault", provider: "player-one", id: "item-1" } as const;
const SPEC = { id: "cliproxyapi", argv: ["/etc/1p/tools/cliproxyapi/cli-proxy-api"], cwd: "/data/state/services/x" };

type Seam = { name: string; viaSdk: (api: object) => Promise<{ ok: boolean }>; ran: string };

const SEAMS: Seam[] = [
  { name: "ensureHostApp", viaSdk: (api) => sdk.ensureHostApp(api, SPEC), ran: "ensure player-one-cloud cliproxyapi" },
  {
    name: "removeHostApp",
    viaSdk: (api) => sdk.removeHostApp(api, "cliproxyapi"),
    ran: "remove player-one-cloud cliproxyapi",
  },
  {
    name: "connectRouterAsOperator",
    viaSdk: (api) => sdk.connectRouterAsOperator(api, { baseUrl: "http://127.0.0.1:8317", managementKeyRef: REF }),
    ran: "connect player-one-cloud",
  },
  { name: "disconnectRouterAsOperator", viaSdk: (api) => sdk.disconnectRouterAsOperator(api), ran: "remove-provider" },
  {
    name: "generateOperatorSecret",
    viaSdk: (api) =>
      sdk.generateOperatorSecret(api, { name: "cliproxy-management-key", sourceId: "cliproxy-management-key" }),
    ran: "generate player-one-cloud",
  },
  {
    name: "deleteOperatorSecret",
    viaSdk: (api) => sdk.deleteOperatorSecret(api, REF),
    ran: "delete-secret player-one-cloud",
  },
];

function viaBridge(name: string, api: unknown): Promise<{ ok: boolean }> {
  const bridge = getHostAppsOperatorBridge();
  if (!bridge) {
    throw new Error("bridge not registered");
  }
  switch (name) {
    case "ensureHostApp":
      return bridge.ensureHostApp(api, SPEC);
    case "removeHostApp":
      return bridge.removeHostApp(api, "cliproxyapi");
    case "connectRouterAsOperator":
      return bridge.connectRouterAsOperator(api, { baseUrl: "http://127.0.0.1:8317", managementKeyRef: REF });
    case "disconnectRouterAsOperator":
      return bridge.disconnectRouterAsOperator(api);
    case "generateOperatorSecret":
      return bridge.generateOperatorSecret(api, { name: "k", sourceId: "k" });
    default:
      return bridge.deleteOperatorSecret(api, REF);
  }
}

beforeEach(() => {
  calls.list = [];
  hostSite.ensure = undefined;
  hostSite.remove = undefined;
  clearPlatformCallerCheckerForTest();
  registerHostAppsOperatorBridge(createHostAppsOperatorBridge());
});

afterEach(() => {
  clearPlatformCallerCheckerForTest();
  registerHostAppsOperatorBridge(null);
});

describe("operator-only host-apps calls refuse anything but an operator extension's api", () => {
  for (const seam of SEAMS) {
    it(`${seam.name}: an ordinary plugin and a hand-built api are refused, and nothing behind it runs`, async () => {
      const { operator, ordinary, forged } = apis();
      for (const caller of [ordinary, forged, null, undefined, "player-one-cloud"] as unknown[]) {
        expect(await seam.viaSdk(caller as object)).toEqual({
          ok: false,
          code: "operator_only",
          message: "Only an operator extension may make this call, with its own plugin api.",
        });
        expect(await viaBridge(seam.name, caller)).toMatchObject({ ok: false, code: "operator_only" });
      }
      expect(calls.list).toEqual([]);

      // The operator extension's own api goes through, named by its plugin id.
      await seam.viaSdk(operator);
      expect(calls.list).toContain(seam.ran);
    });
  }

  it("answers unavailable, without throwing, before the gateway installed the bridge", async () => {
    registerHostAppsOperatorBridge(null);
    const { operator } = apis();
    for (const seam of SEAMS) {
      expect(await seam.viaSdk(operator)).toMatchObject({ ok: false, code: "unavailable" });
    }
    expect(calls.list).toEqual([]);
  });
});

describe("ensureHostApp and removeHostApp results", () => {
  // host-site's registry is an agent-tool module, so it answers in its own terms and the seam's `{ ok, code,
  // message }` is built in the bridge: the codes and shapes the extension depends on are the interface's.
  it("passes a done answer on as ok, and a declined one as its code and message", async () => {
    const { operator } = apis();
    expect(await sdk.ensureHostApp(operator, SPEC)).toEqual({
      ok: true,
      id: "cliproxyapi",
      created: true,
      changed: false,
    });
    expect(await sdk.removeHostApp(operator, "cliproxyapi")).toEqual({ ok: true, removed: true });

    hostSite.ensure = { declined: "id_taken", message: "taken" };
    expect(await sdk.ensureHostApp(operator, SPEC)).toEqual({ ok: false, code: "id_taken", message: "taken" });
    for (const declined of ["not_owner", "stop_failed", "invalid_params", "unavailable"]) {
      hostSite.remove = { declined, message: `said ${declined}` };
      expect(await sdk.removeHostApp(operator, "cliproxyapi")).toEqual({
        ok: false,
        code: declined,
        message: `said ${declined}`,
      });
    }
  });
});

describe("disconnectRouterAsOperator", () => {
  const ROW = {
    id: "cliproxy",
    type: "cliproxy",
    baseUrl: "http://127.0.0.1:8317/v1",
    enabled: true,
    discovery: true,
    position: 0,
    meta: { routerPanel: { managementKeyVaultItemId: "mgmt-made-by-extension" } },
  };
  const ownsItem = async (pluginId: string, itemId: string) =>
    pluginId === "player-one-cloud" && itemId === "mgmt-made-by-extension";

  it("acknowledges the references list it has just read, then runs providers.delete's removal", async () => {
    const gates: unknown[] = [];
    const answer = await disconnectRouterAsOperatorFor("player-one-cloud", undefined, {
      getProvider: () => ROW,
      ownsItem,
      disconnectGate: async (_from, acknowledged) => {
        gates.push(acknowledged);
        return acknowledged === "fp-1"
          ? { go: true }
          : {
              go: false,
              payload: {
                error: "references_left",
                message: "",
                refuses: false,
                check: { fingerprint: "fp-1" },
              } as never,
            };
      },
      removeProvider: async (id) => {
        calls.list.push(`remove-provider ${id}`);
        return {
          ok: true,
          removedProfiles: ["cliproxy:default", "anthropic:via:cliproxy:a1"],
          removedVaultItems: ["minted-1"],
          vaultCleanupPending: false,
          routerClientKeyLeftovers: [{ label: "default", message: "the router could not be reached" }],
        };
      },
    });
    expect(gates).toEqual([undefined, "fp-1"]);
    expect(calls.list).toEqual(["remove-provider cliproxy"]);
    expect(answer).toEqual({
      ok: true,
      removed: true,
      removedProfiles: ["cliproxy:default", "anthropic:via:cliproxy:a1"],
      removedVaultItems: ["minted-1"],
      vaultCleanupPending: false,
      routerClientKeyLeftovers: [{ label: "default", message: "the router could not be reached" }],
    });
  });

  it("is idempotent when there is no row, and refuses a row that is not a router", async () => {
    const removeProvider = vi.fn();
    expect(
      await disconnectRouterAsOperatorFor("player-one-cloud", "cliproxy", {
        getProvider: () => undefined,
        removeProvider,
      }),
    ).toEqual({ ok: true, removed: false, removedProfiles: [], removedVaultItems: [], vaultCleanupPending: false });
    expect(
      await disconnectRouterAsOperatorFor("player-one-cloud", "openai", {
        getProvider: () => ({ ...ROW, id: "openai", type: "openai", baseUrl: "https://api.openai.com/v1" }),
        removeProvider,
      }),
    ).toMatchObject({ ok: false, code: "not_router" });
    expect(removeProvider).not.toHaveBeenCalled();
  });

  it("tells the gate when the router's removal leaves no account on the install", async () => {
    going.profiles = ["cliproxy:default", "anthropic:via:cliproxy:a2"];
    going.noAccountLeft = true;
    const seen: unknown[] = [];
    try {
      await disconnectRouterAsOperatorFor("player-one-cloud", undefined, {
        getProvider: () => ROW,
        ownsItem,
        disconnectGate: async (_from, _ack, deps) => {
          seen.push(deps);
          return { go: true };
        },
        leavesEmpty: async () => undefined,
        removeProvider: async () => ({
          ok: true,
          removedProfiles: [],
          removedVaultItems: [],
          vaultCleanupPending: false,
        }),
      });
    } finally {
      going.profiles = [];
      going.noAccountLeft = false;
    }
    expect(seen).toEqual([{ noAccountLeft: true }]);
  });

  it("never removes a router whose accounts are the only ones left in a pool", async () => {
    const removeProvider = vi.fn();
    const answer = await disconnectRouterAsOperatorFor("player-one-cloud", undefined, {
      getProvider: () => ROW,
      ownsItem,
      disconnectGate: async () => ({ go: true }),
      leavesEmpty: async () => ({
        code: "removal_leaves_empty" as const,
        message: "Removing cliproxy would leave account pool G1 with no account, so it was not removed.",
        details: { pools: ["account pool G1 (used by agent coder)"], authOrder: [], unread: [] },
      }),
      removeProvider,
    });
    expect(answer).toEqual({
      ok: false,
      code: "unavailable",
      message: "Removing cliproxy would leave account pool G1 with no account, so it was not removed.",
    });
    expect(removeProvider).not.toHaveBeenCalled();
  });

  it("never acknowledges away a routing rule, agent or setting that still uses the router", async () => {
    const gates: unknown[] = [];
    const removeProvider = vi.fn();
    const answer = await disconnectRouterAsOperatorFor("player-one-cloud", undefined, {
      getProvider: () => ROW,
      ownsItem,
      disconnectGate: async (_from, acknowledged) => {
        gates.push(acknowledged);
        return {
          go: false,
          payload: {
            error: "references_left",
            message: "1 routing chain or fallback still name cliproxy, so it was not disconnected.",
            refuses: true,
            check: { fingerprint: "fp-1" },
          },
        } as never;
      },
      removeProvider,
    });
    expect(gates).toEqual([undefined]);
    expect(answer).toEqual({
      ok: false,
      code: "unavailable",
      message: "1 routing chain or fallback still name cliproxy, so it was not disconnected.",
    });
    expect(removeProvider).not.toHaveBeenCalled();
  });

  it("removes nothing when the references change between its read and its acknowledgement", async () => {
    const removeProvider = vi.fn();
    const answer = await disconnectRouterAsOperatorFor("player-one-cloud", undefined, {
      getProvider: () => ROW,
      ownsItem,
      disconnectGate: async () =>
        ({
          go: false,
          payload: {
            error: "references_left",
            message: "",
            refuses: false,
            check: { fingerprint: `fp-${Math.random()}` },
          },
        }) as never,
      removeProvider,
    });
    expect(answer).toMatchObject({ ok: false, code: "unavailable" });
    expect(removeProvider).not.toHaveBeenCalled();
  });

  // Review P1-1 (#1052): a router the customer set up or linked themselves is never removed by the extension.
  it("refuses not_owner, removing nothing, unless the row's management key is one this extension made", async () => {
    const removeProvider = vi.fn();
    const gate = vi.fn();
    const customers = {
      ...ROW,
      baseUrl: "https://router.example/v1",
      meta: { routerPanel: { managementKeyVaultItemId: "mgmt-typed-by-operator" } },
    };
    for (const [row, pluginId] of [
      [customers, "player-one-cloud"], // linked on Admin → Accounts with the operator's own key
      [{ ...ROW, meta: undefined }, "player-one-cloud"], // no management key linked at all
      [ROW, "another-extension"], // set up by a different extension
    ] as const) {
      expect(
        await disconnectRouterAsOperatorFor(pluginId, undefined, {
          getProvider: () => row,
          ownsItem,
          disconnectGate: gate,
          removeProvider,
        }),
      ).toMatchObject({ ok: false, code: "not_owner" });
    }
    expect(
      await disconnectRouterAsOperatorFor("player-one-cloud", undefined, {
        getProvider: () => ROW,
        ownsItem: async () => "unavailable",
        disconnectGate: gate,
        removeProvider,
      }),
    ).toMatchObject({ ok: false, code: "unavailable" });
    expect(gate).not.toHaveBeenCalled();
    expect(removeProvider).not.toHaveBeenCalled();
  });
});

describe("registerPlatformCallerChecker operator-only guard and single-registration rules", () => {
  const dummyChecker = {
    check: async () => ({ outcome: "allow" as const, actor: "product:fold", expiresAtMs: Date.now() + 60_000 }),
  };

  it("refuses ordinary plugins, forged apis, and missing bridge without registering anything", () => {
    const { ordinary, forged } = apis();
    for (const caller of [ordinary, forged, null, undefined, "player-one-cloud"] as unknown[]) {
      expect(sdk.registerPlatformCallerChecker(caller as object, dummyChecker)).toEqual({
        ok: false,
        code: "operator_only",
        message: expect.any(String),
      });
    }
    expect(getPlatformCallerChecker()).toBeUndefined();

    registerHostAppsOperatorBridge(null);
    const { operator } = apis();
    expect(sdk.registerPlatformCallerChecker(operator, dummyChecker)).toEqual({
      ok: false,
      code: "unavailable",
      message: expect.any(String),
    });
    expect(getPlatformCallerChecker()).toBeUndefined();
  });

  it("validates checker shape, refuses a second active registration, and allows re-registering after unregister", () => {
    const { operator } = apis();
    expect(sdk.registerPlatformCallerChecker(operator, null as never)).toMatchObject({
      ok: false,
      code: "invalid_params",
    });
    expect(sdk.registerPlatformCallerChecker(operator, {} as never)).toMatchObject({
      ok: false,
      code: "invalid_params",
    });

    const first = sdk.registerPlatformCallerChecker(operator, dummyChecker);
    expect(first.ok).toBe(true);
    expect(getPlatformCallerChecker()?.pluginId).toBe("player-one-cloud");
    expect(getPlatformCallerChecker()?.checker).toBe(dummyChecker);

    const secondChecker = {
      check: async () => ({ outcome: "refuse" as const, code: "no-access" as const, message: "no" }),
    };
    expect(sdk.registerPlatformCallerChecker(operator, secondChecker)).toEqual({
      ok: false,
      code: "already_registered",
      message: expect.stringContaining("player-one-cloud"),
    });
    expect(getPlatformCallerChecker()?.checker).toBe(dummyChecker);

    if (first.ok) {
      first.unregister();
      // Idempotent second unregister is a no-op.
      first.unregister();
    }
    expect(getPlatformCallerChecker()).toBeUndefined();

    const replacement = sdk.registerPlatformCallerChecker(operator, secondChecker);
    expect(replacement.ok).toBe(true);
    expect(getPlatformCallerChecker()?.checker).toBe(secondChecker);
  });
});

describe("mintInstanceServiceToken operator-only seam", () => {
  it("refuses ordinary plugins, forged apis, missing bridge, and invalid params", async () => {
    const { operator, ordinary, forged } = apis();
    for (const caller of [ordinary, forged, null, undefined, "player-one-cloud"] as unknown[]) {
      expect(await sdk.mintInstanceServiceToken(caller as object)).toEqual({
        ok: false,
        code: "operator_only",
        message: expect.any(String),
      });
    }
    expect(await sdk.mintInstanceServiceToken(operator, { audience: "bad audience" })).toMatchObject({
      ok: false,
      code: "invalid_params",
    });
    expect(await sdk.mintInstanceServiceToken(operator, { audience: "" })).toMatchObject({
      ok: false,
      code: "invalid_params",
    });
    expect(await sdk.mintInstanceServiceToken(operator, { forceRefresh: "yes" as never })).toMatchObject({
      ok: false,
      code: "invalid_params",
    });

    registerHostAppsOperatorBridge(null);
    expect(await sdk.mintInstanceServiceToken(operator)).toEqual({
      ok: false,
      code: "unavailable",
      message: expect.any(String),
    });
  });

  it("mints audience-scoped and default-audience service tokens, supports forceRefresh and rotation, and maps errors", async () => {
    const { operator } = apis();
    const tokenCalls: Array<{ body: string }> = [];
    let currentSecret = "secret-v1"; // secret-scan-ok: inert fixture
    let tokenCounter = 0;
    let tokenStatus = 200;

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/.well-known/openid-configuration")) {
        return new Response(
          JSON.stringify({
            issuer: "https://auth.example.test/",
            token_endpoint: "https://auth.example.test/connect/token",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://auth.example.test/connect/token") {
        const body =
          typeof init?.body === "string"
            ? init.body
            : init?.body instanceof URLSearchParams
              ? init.body.toString()
              : "";
        tokenCalls.push({ body });
        if (tokenStatus !== 200) {
          return new Response(JSON.stringify({ error: "invalid_client" }), {
            status: tokenStatus,
            headers: { "content-type": "application/json" },
          });
        }
        tokenCounter += 1;
        return new Response(
          JSON.stringify({
            access_token: `jwt-${tokenCounter}`, // secret-scan-ok: inert fixture
            token_type: "Bearer",
            expires_in: 300,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    let resolutionMode: "available" | "not-configured" | "vault-unavailable" = "available";
    registerHostAppsOperatorBridge(
      createHostAppsOperatorBridge({
        resolveInstanceOidcClient: async () => {
          if (resolutionMode === "not-configured") {
            return { status: "not-configured" };
          }
          if (resolutionMode === "vault-unavailable") {
            return { status: "vault-unavailable", error: new Error("Vault locked") };
          }
          return {
            status: "available",
            client: {
              issuer: "https://auth.example.test/",
              clientId: "app-host-1",
              clientSecret: currentSecret, // secret-scan-ok: inert fixture
            },
          };
        },
        instanceTokenFetch: fakeFetch,
      }),
    );

    // Default platform audience (omits audience parameter) and caches.
    const first = await sdk.mintInstanceServiceToken(operator);
    expect(first).toEqual({ ok: true, accessToken: "jwt-1", expiresAtMs: expect.any(Number) });
    expect(await sdk.mintInstanceServiceToken(operator)).toEqual(first);
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0].body).not.toContain("audience=");

    // Explicit audience ("connect") uses separate cache entry.
    const connectTok = await sdk.mintInstanceServiceToken(operator, { audience: "connect" });
    expect(connectTok).toEqual({ ok: true, accessToken: "jwt-2", expiresAtMs: expect.any(Number) });
    expect(tokenCalls).toHaveLength(2);
    expect(tokenCalls[1].body).toContain("audience=connect");

    // forceRefresh mints a fresh token.
    const refreshed = await sdk.mintInstanceServiceToken(operator, { audience: "connect", forceRefresh: true });
    expect(refreshed).toEqual({ ok: true, accessToken: "jwt-3", expiresAtMs: expect.any(Number) });
    expect(tokenCalls).toHaveLength(3);

    // Live secret rotation invalidates cache and uses new secret.
    currentSecret = "secret-v2"; // secret-scan-ok: inert fixture
    const rotated = await sdk.mintInstanceServiceToken(operator, { audience: "connect" });
    expect(rotated).toEqual({ ok: true, accessToken: "jwt-4", expiresAtMs: expect.any(Number) });
    expect(tokenCalls).toHaveLength(4);

    // 401 maps to credentials_refused.
    tokenStatus = 401;
    expect(await sdk.mintInstanceServiceToken(operator, { audience: "connect", forceRefresh: true })).toMatchObject({
      ok: false,
      code: "credentials_refused",
    });

    // Vault unavailable maps to token_unavailable, unconfigured maps to not_configured.
    tokenStatus = 200;
    resolutionMode = "vault-unavailable";
    expect(await sdk.mintInstanceServiceToken(operator)).toMatchObject({
      ok: false,
      code: "token_unavailable",
    });
    resolutionMode = "not-configured";
    expect(await sdk.mintInstanceServiceToken(operator)).toMatchObject({
      ok: false,
      code: "not_configured",
    });
  });
});
