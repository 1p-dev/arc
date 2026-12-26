import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KimiCredentialValidationError,
  KimiCredentialValidationUnavailableError,
} from "../../agents/providers/kimi-credential-validation.js";
import {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
} from "../../agents/providers/provider-credential-validation.js";
import {
  closeProvidersStore,
  getProvider,
  readProviders,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import { ErrorCodes } from "../protocol/index.js";
import { providerConnectErrorShape, providersHandlers, resolveUpsertEnabled } from "./providers.js";
import type { GatewayClient } from "./types.js";

const flushModelProviderCaches = vi.hoisted(() => vi.fn(() => ({ cleared: [], failed: [] })));
const authProfiles = vi.hoisted(() => ({
  deleteForProvider: vi.fn(
    async (): Promise<{ status: "updated"; removedProfiles: string[] } | { status: "store_unavailable" }> => ({
      status: "updated",
      removedProfiles: [],
    }),
  ),
}));

// The disconnect check reads every store; these tests set its answer (its own tests are disconnect-references.test.ts).
const gate = vi.hoisted(() => ({
  disconnectGate: vi.fn(async (_from: string, _ack: unknown): Promise<unknown> => ({ go: true })),
}));
vi.mock("./disconnect-references.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./disconnect-references.js")>()),
  ...gate,
}));
const vaultCleanup = vi.hoisted(() => ({
  calls: [] as Array<{ provider: string; labels: string[]; profileIds: string[] }>,
}));

vi.mock("../../agents/model-provider-cache.js", () => ({ flushModelProviderCaches }));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  deleteProviderVaultCredentials: async (params: { provider: string; labels: string[]; profileIds: string[] }) => {
    vaultCleanup.calls.push(params);
    return [];
  },
}));
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  deleteAuthProfilesForProvider: authProfiles.deleteForProvider,
}));

type RespondCall = [boolean, unknown?, { code: number; message: string }?];

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: {
      id: "player-one-control-ui",
      displayName: "Player One",
      version: "1",
      platform: "test",
      mode: "ui",
    },
  },
} as unknown as GatewayClient;

function call(method: string, params: Record<string, unknown>, client: GatewayClient | null = null) {
  const respond = vi.fn();
  const handler = providersHandlers[method];
  return {
    respond,
    run: async () =>
      await handler({
        params,
        respond: respond as never,
        context: {} as never,
        client,
        req: { type: "req", id: "req-1", method },
        isWebchatConnect: () => false,
      }),
  };
}

const ok = (respond: ReturnType<typeof vi.fn>) => respond.mock.calls[0] as RespondCall | undefined;
/** The rows a providers.list call answered with. */
const listed = (respond: ReturnType<typeof vi.fn>) =>
  (ok(respond)?.[1] as { providers?: Array<{ id: string; needsAddress?: boolean }> } | undefined)?.providers ?? [];

describe("providers.* handlers", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-rpc-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    flushModelProviderCaches.mockClear();
    gate.disconnectGate.mockReset().mockResolvedValue({ go: true });
    authProfiles.deleteForProvider.mockReset().mockResolvedValue({
      status: "updated",
      removedProfiles: [],
    });
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    vi.unstubAllGlobals();
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("rejects invalid params", async () => {
    const { respond, run } = call("providers.list", { extra: true });
    await run();
    expect(ok(respond)?.[0]).toBe(false);
    expect(ok(respond)?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
  });

  it("set rejects a credential field in the payload", async () => {
    const { respond, run } = call("providers.set", {
      provider: { id: "m5", type: "openai_compat", baseUrl: "http://h/v1", apiKey: "sk-secret" },
    });
    await run();
    expect(ok(respond)?.[0]).toBe(false);
    expect(ok(respond)?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(readProviders()).toHaveLength(0); // nothing persisted
  });

  it("never lets anyone connect or change Player One Voice, which the platform supplies", async () => {
    const provider = { id: "player-one-voice", type: "openai_compat", baseUrl: "https://api.groq.com/openai/v1" };
    const attempts: Array<[string, Record<string, unknown>]> = [
      ["providers.set", { provider }],
      [
        "providers.connect",
        { provider, credentialRef: { source: "vault", provider: "player-one", id: "captured-item" } },
      ],
    ];
    for (const [method, params] of attempts) {
      const { respond, run } = call(method, params);
      await run();
      expect(ok(respond)?.[0]).toBe(false);
      expect(ok(respond)?.[2]?.message).toMatch(/Player One Voice/);
    }
    expect(readProviders()).toHaveLength(0); // nothing persisted
  });

  it("set persists a connection (enabled defaults to true)", async () => {
    const { respond, run } = call("providers.set", {
      provider: { id: "m5", type: "openai_compat", baseUrl: "http://h/v1", discovery: true },
    });
    await run();
    expect(ok(respond)?.[0]).toBe(true);
    const stored = getProvider("m5");
    expect(stored).toMatchObject({
      id: "m5",
      type: "openai_compat",
      baseUrl: "http://h/v1",
      enabled: true,
      discovery: true,
    });
  });

  it("an upsert preserves an existing operator disable unless enabled is stated (#488)", async () => {
    // Helper contract: new row defaults on; existing bit preserved; explicit wins.
    expect(resolveUpsertEnabled({ requested: undefined, existing: undefined })).toBe(true);
    expect(resolveUpsertEnabled({ requested: undefined, existing: false })).toBe(false);
    expect(resolveUpsertEnabled({ requested: undefined, existing: true })).toBe(true);
    expect(resolveUpsertEnabled({ requested: true, existing: false })).toBe(true);
    expect(resolveUpsertEnabled({ requested: false, existing: true })).toBe(false);

    // Through the RPC: the operator switches m5 off, then an edit that omits
    // `enabled` (a base-URL change, a reconnect) must not turn it back on.
    await call("providers.set", {
      provider: { id: "m5", type: "openai_compat", baseUrl: "http://h/v1", enabled: false },
    }).run();
    expect(getProvider("m5")?.enabled).toBe(false);
    await call("providers.set", {
      provider: { id: "m5", type: "openai_compat", baseUrl: "http://h2/v1" },
    }).run();
    expect(getProvider("m5")).toMatchObject({ baseUrl: "http://h2/v1", enabled: false });
    // Stating enabled: true as the operator turns it back on.
    await call(
      "providers.set",
      {
        provider: { id: "m5", type: "openai_compat", baseUrl: "http://h2/v1", enabled: true },
      },
      OPERATOR_CLIENT,
    ).run();
    expect(getProvider("m5")?.enabled).toBe(true);
  });

  it("get returns the stored provider, null for unknown", async () => {
    await call("providers.set", {
      provider: { id: "m5", type: "openai_compat", baseUrl: "http://h/v1" },
    }).run();

    const got = call("providers.get", { id: "m5" });
    await got.run();
    expect((ok(got.respond)?.[1] as { provider?: { id: string } })?.provider?.id).toBe("m5");

    const missing = call("providers.get", { id: "nope" });
    await missing.run();
    expect((ok(missing.respond)?.[1] as { provider: unknown })?.provider).toBeNull();
  });

  it("list, delete, setEnabled and setOrder mutate the store and delete flushes caches", async () => {
    await call("providers.set", {
      provider: { id: "a", type: "openai_compat", baseUrl: "http://a/v1" },
    }).run();
    await call("providers.set", {
      provider: { id: "b", type: "ollama", baseUrl: "http://b" },
    }).run();

    const list = call("providers.list", {});
    await list.run();
    expect((ok(list.respond)?.[1] as { providers: unknown[] })?.providers).toHaveLength(2);

    await call("providers.setEnabled", { id: "a", enabled: false }).run();
    expect(getProvider("a")?.enabled).toBe(false);

    // There is one provider order, the routing store's, so the RPC that wrote a second one is gone.
    expect(providersHandlers["providers.setOrder"]).toBeUndefined();

    const del = call("providers.delete", { id: "a" }, OPERATOR_CLIENT);
    await del.run();
    expect(ok(del.respond)?.[0]).toBe(true);
    expect(getProvider("a")).toBeUndefined();
    expect(flushModelProviderCaches).toHaveBeenCalledOnce();
  });

  it("list marks a router saved without its address needsAddress, and only that row (F4)", async () => {
    // A user-address router row with no base_url (an older row), one with its address, and a
    // custom endpoint with none: only the first needs its router address.
    upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: true, discovery: true }, "seed");
    upsertProvider({ id: "m5", type: "openai_compat", enabled: true, discovery: true }, "seed");
    const blank = call("providers.list", {});
    await blank.run();
    const rows = listed(blank.respond);
    expect(rows.find((row) => row.id === "cliproxy")?.needsAddress).toBe(true);
    expect(rows.find((row) => row.id === "m5")).not.toHaveProperty("needsAddress");

    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "https://router.example.com/v1", enabled: true, discovery: true },
      "seed",
    );
    const set = call("providers.list", {});
    await set.run();
    const after = listed(set.respond);
    expect(after.find((row) => row.id === "cliproxy")).not.toHaveProperty("needsAddress");
  });

  it("delete removes nothing while things still name the connection, and answers the list (T-763d03a052cd)", async () => {
    await call("providers.set", {
      provider: { id: "a", type: "openai_compat", baseUrl: "http://a/v1" },
    }).run();
    const payload = { error: "references_left", message: "1 cron job still name a.", check: { fingerprint: "fp1" } };
    gate.disconnectGate.mockResolvedValueOnce({ go: false, payload });

    const del = call("providers.delete", { id: "a" }, OPERATOR_CLIENT);
    await del.run();

    expect(gate.disconnectGate).toHaveBeenCalledWith(
      "a",
      undefined,
      expect.objectContaining({ noAccountLeft: expect.any(Boolean) }),
    );
    expect(ok(del.respond)?.[0]).toBe(false);
    expect(ok(del.respond)?.[1]).toEqual(payload);
    expect(getProvider("a")).toBeDefined();
    expect(authProfiles.deleteForProvider).not.toHaveBeenCalled();
    expect(flushModelProviderCaches).not.toHaveBeenCalled();
  });

  it("delete passes the acknowledgement to the check and removes it when the check lets it go", async () => {
    await call("providers.set", {
      provider: { id: "a", type: "openai_compat", baseUrl: "http://a/v1" },
    }).run();
    const del = call("providers.delete", { id: "a", acknowledgeReferences: "fp1" });
    await del.run();
    expect(gate.disconnectGate).toHaveBeenCalledWith(
      "a",
      "fp1",
      expect.objectContaining({ noAccountLeft: expect.any(Boolean) }),
    );
    expect(ok(del.respond)?.[0]).toBe(true);
    expect(getProvider("a")).toBeUndefined();
  });

  it("cleans up only the connection's own Vault items when a router with derived accounts is removed (router S3)", async () => {
    await call("providers.set", {
      provider: { id: "cliproxy", type: "cliproxy", baseUrl: "https://router.example.com/v1" },
    }).run();
    vaultCleanup.calls.length = 0;
    authProfiles.deleteForProvider.mockResolvedValueOnce({
      status: "updated",
      removedProfiles: ["cliproxy:default", "cliproxy:a1", "cliproxy:a2"],
      derivedProfiles: ["cliproxy:a1", "cliproxy:a2"],
    } as never);
    const del = call("providers.delete", { id: "cliproxy" });
    await del.run();
    expect(ok(del.respond)?.[0]).toBe(true);
    // The derived accounts share the connection's key and own no Vault item: their labels name none.
    expect(vaultCleanup.calls).toEqual([
      { provider: "cliproxy", labels: ["default"], profileIds: ["cliproxy:default"] },
    ]);
    expect((ok(del.respond)?.[1] as { removedProfiles?: string[] })?.removedProfiles).toEqual([
      "cliproxy:default",
      "cliproxy:a1",
      "cliproxy:a2",
    ]);
  });

  it("does not hide a provider when durable auth-profile removal fails", async () => {
    await call("providers.set", {
      provider: { id: "a", type: "openai_compat", baseUrl: "http://a/v1" },
    }).run();
    authProfiles.deleteForProvider.mockResolvedValueOnce({ status: "store_unavailable" });

    const del = call("providers.delete", { id: "a" }, OPERATOR_CLIENT);
    await del.run();

    expect(ok(del.respond)?.[0]).toBe(false);
    expect(ok(del.respond)?.[2]?.code).toBe(ErrorCodes.UNAVAILABLE);
    expect(getProvider("a")).toBeDefined();
    expect(flushModelProviderCaches).not.toHaveBeenCalled();
  });

  it("test errors when given neither id nor provider", async () => {
    const { respond, run } = call("providers.test", {});
    await run();
    expect(ok(respond)?.[0]).toBe(false);
    expect(ok(respond)?.[2]?.message).toMatch(/needs an id or a provider/);
  });

  it("test errors for an unknown stored id", async () => {
    const { respond, run } = call("providers.test", { id: "ghost" });
    await run();
    expect(ok(respond)?.[0]).toBe(false);
    expect(ok(respond)?.[2]?.message).toMatch(/unknown provider/);
  });

  it("test probes an inline connection (curated -> nothing to probe)", async () => {
    const { respond, run } = call("providers.test", { provider: { id: "x", type: "anthropic" } });
    await run();
    expect(ok(respond)?.[0]).toBe(true);
    const payload = ok(respond)?.[1] as { result?: { reachable: boolean; error?: string } } | undefined;
    expect(payload?.result?.reachable).toBe(false);
    expect(payload?.result?.error).toMatch(/no operator endpoint/);
  });

  it("test probes a stored connection over the network", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "x" }] }), { status: 200 })),
    );
    await call("providers.set", {
      provider: { id: "m5", type: "openai_compat", baseUrl: "http://h/v1" },
    }).run();
    const probe = call("providers.test", { id: "m5" });
    await probe.run();
    const payload = ok(probe.respond)?.[1] as { result?: { reachable: boolean; modelCount?: number } } | undefined;
    expect(payload?.result).toMatchObject({ reachable: true, modelCount: 1 });
  });

  it("discover errors when given neither id nor provider", async () => {
    const { respond, run } = call("providers.discover", {});
    await run();
    expect(ok(respond)?.[0]).toBe(false);
    expect(ok(respond)?.[2]?.message).toMatch(/needs an id or a provider/);
  });

  it("discover errors for an unknown stored id", async () => {
    const { respond, run } = call("providers.discover", { id: "ghost" });
    await run();
    expect(ok(respond)?.[0]).toBe(false);
    expect(ok(respond)?.[2]?.message).toMatch(/unknown provider/);
  });

  it("discover rejects a credential field inside the provider payload", async () => {
    const { respond, run } = call("providers.discover", {
      provider: { id: "x", type: "openai_compat", baseUrl: "http://h/v1", apiKey: "sk-secret" },
    });
    await run();
    expect(ok(respond)?.[0]).toBe(false);
    expect(ok(respond)?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
  });

  it("discover returns the live model ids for a stored connection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ data: [{ id: "alpha" }, { id: "beta" }] }), {
            status: 200,
          }),
      ),
    );
    await call("providers.set", {
      provider: { id: "m5", type: "openai_compat", baseUrl: "http://h/v1", discovery: true },
    }).run();
    const disc = call("providers.discover", { id: "m5" });
    await disc.run();
    const payload = ok(disc.respond)?.[1] as { result?: { models?: string[] } } | undefined;
    expect(payload?.result?.models).toEqual(["alpha", "beta"]);
  });

  it("discover rejects raw credential strings before any provider request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const disc = call("providers.discover", {
      provider: { id: "new", type: "openai_compat", baseUrl: "http://h/v1" },
      apiKey: "sk-just-typed",
    });
    await disc.run();
    expect(ok(disc.respond)?.[0]).toBe(false);
    expect(ok(disc.respond)?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(ok(disc.respond)?.[2]?.message).toMatch(/raw provider credentials/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // providers.connect's happy path writes to auth-profiles (real single-store), so
  // the provider credential service covers ref linkage. These cases prove the
  // RPC rejects unsafe input before any auth-store write.
  it("connect requires a native credentialRef", async () => {
    const { respond, run } = call("providers.connect", {
      provider: { id: "z", type: "openai_compat", baseUrl: "http://h/v1" },
    });
    await run();
    expect(ok(respond)?.[0]).toBe(false);
    expect(ok(respond)?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
  });

  it("connect rejects a credential field inside the provider payload", async () => {
    const { respond, run } = call("providers.connect", {
      provider: { id: "z", type: "openai_compat", baseUrl: "http://h/v1", apiKey: "sk-inner" },
      credentialRef: { source: "vault", provider: "player-one", id: "captured-item" },
    });
    await run();
    expect(ok(respond)?.[0]).toBe(false);
    expect(ok(respond)?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(readProviders()).toHaveLength(0); // nothing persisted
  });

  it("connect and discover take requestedBy only as a non-empty string, before anything is linked", async () => {
    for (const [method, requestedBy] of [
      ["providers.connect", 7],
      ["providers.connect", " "],
      ["providers.discover", ["main"]],
    ] as const) {
      const { respond, run } = call(method, {
        provider: { id: "z", type: "openai_compat", baseUrl: "http://h/v1" },
        credentialRef: { source: "vault", provider: "player-one", id: "captured-item" },
        requestedBy,
      });
      await run();
      expect(ok(respond)?.[0]).toBe(false);
      expect(ok(respond)?.[2]?.message).toMatch(/requestedBy/);
    }
    expect(readProviders()).toHaveLength(0);
  });

  it("connect rejects raw strings and legacy vault tokens", async () => {
    for (const params of [
      {
        provider: { id: "z", type: "openai_compat", baseUrl: "http://h/v1" },
        apiKey: "sk-raw",
      },
      {
        provider: { id: "z", type: "openai_compat", baseUrl: "http://h/v1" },
        credentialRef: "vault:legacy-token",
      },
    ]) {
      const { respond, run } = call("providers.connect", params);
      await run();
      expect(ok(respond)?.[0]).toBe(false);
      expect(ok(respond)?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
    }
    expect(readProviders()).toHaveLength(0);
  });

  it("marks only pre-link Kimi validation failures as safe to discard", () => {
    expect(providerConnectErrorShape(new KimiCredentialValidationError("wrong surface"))).toEqual({
      code: ErrorCodes.INVALID_REQUEST,
      message: "wrong surface",
      details: { safeToDiscardCredentialRef: true },
    });
    expect(providerConnectErrorShape(new KimiCredentialValidationUnavailableError("probe unavailable"))).toEqual({
      code: ErrorCodes.UNAVAILABLE,
      message: "probe unavailable",
      details: { safeToDiscardCredentialRef: true },
    });
    expect(providerConnectErrorShape(new Error("post-link failure"))).toEqual({
      code: ErrorCodes.UNAVAILABLE,
      message: "post-link failure",
    });
  });

  // The shared pair a provider validated by one free GET uses (TypeSafe is the
  // first). A refused key is the customer's to fix; an unreachable provider is
  // not. Both happen before the profile is linked, so the captured vault item
  // authenticates nothing and the browser may discard it.
  it("marks shared pre-link credential validation failures as safe to discard", () => {
    expect(providerConnectErrorShape(new ProviderCredentialValidationError("key refused"))).toEqual({
      code: ErrorCodes.INVALID_REQUEST,
      message: "key refused",
      details: { safeToDiscardCredentialRef: true },
    });
    expect(providerConnectErrorShape(new ProviderCredentialValidationUnavailableError("probe unavailable"))).toEqual({
      code: ErrorCodes.UNAVAILABLE,
      message: "probe unavailable",
      details: { safeToDiscardCredentialRef: true },
    });
  });
});
