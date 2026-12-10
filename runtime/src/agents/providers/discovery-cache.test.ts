import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelDefinitionConfig } from "../../config/types.models.js";

// The refusal has to be legible where the operator already looks. The durable
// half is the connection-status card (provider-discovery-notices.test.ts); this
// captures the other half, so a level demotion to debug is a failing test rather
// than a silent one.
const logMocks = vi.hoisted(() => ({
  warn: vi.fn(),
  debug: vi.fn(),
}));

// The stored records the default refresh reads (tests that pass `providers`
// never reach it).
const storeMocks = vi.hoisted(() => ({ records: [] as ProviderRecord[] }));
vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  readProviders: () => storeMocks.records,
}));

vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({
    warn: logMocks.warn,
    debug: logMocks.debug,
    info: vi.fn(),
    error: vi.fn(),
  }),
}));

import {
  clearProviderDiscoveryBackoff,
  type DiscoverFns,
  getDiscoveredModels,
  getDiscoveredRawModels,
  providerDiscoveryAuthFailure,
  providerDiscoveryNeedsKey,
  refreshProviderDiscovery,
  refreshProviderDiscoveryNow,
  resetDiscoveryCacheForTests,
  syncRouterProviderBackground,
  syncRouterProviderDiscoveryNow,
} from "./discovery-cache.js";
import {
  setCatalogChangedSink,
  setProviderCredentialRefusedSink,
  type ProviderCredentialRefusedEvent,
} from "./events.js";
import { KNOWN_PROVIDERS } from "./known-providers.js";
import type { RouterManagementView } from "./router-provider.types.js";
import type { ProviderRecord } from "./store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "./virtual-account-adapter.js";

const model = (id: string): ModelDefinitionConfig => ({
  id,
  name: id,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 4096,
});

const rec = (over: Partial<ProviderRecord> & { id: string }): ProviderRecord => ({
  type: over.type ?? "openai_compat",
  baseUrl: "http://127.0.0.1:8000",
  api: "openai-completions",
  enabled: true,
  discovery: true,
  position: 0,
  ...over,
});

afterEach(() => {
  resetDiscoveryCacheForTests();
  logMocks.warn.mockReset();
  logMocks.debug.mockReset();
});

describe("provider discovery cache", () => {
  it("returns [] before any refresh", () => {
    expect(getDiscoveredModels("vllm")).toEqual([]);
  });

  it("caches discovered models per provider", async () => {
    const discover: DiscoverFns = {
      ollama: vi.fn(async () => [model("llama3")]),
      openaiCompat: vi.fn(async () => [model("mixtral")]),
    };
    await refreshProviderDiscovery({
      discover,
      providers: [rec({ id: "ollama-local", type: "ollama", api: "ollama" }), rec({ id: "vllm-box" })],
      now: 1000,
    });
    expect(getDiscoveredModels("ollama-local").map((m) => m.id)).toEqual(["llama3"]);
    expect(getDiscoveredModels("vllm-box").map((m) => m.id)).toEqual(["mixtral"]);
  });

  it("dispatches ollama vs openai-compatible by api/type", async () => {
    const ollama = vi.fn(async () => [model("o")]);
    const openaiCompat = vi.fn(async () => [model("c")]);
    await refreshProviderDiscovery({
      discover: { ollama, openaiCompat },
      providers: [
        rec({ id: "ol", type: "ollama", api: "ollama", baseUrl: "http://10.0.0.5:11434" }),
        rec({ id: "vl", type: "vllm", api: "openai-completions" }),
      ],
      now: 1,
    });
    expect(ollama).toHaveBeenCalledWith("http://10.0.0.5:11434", { quiet: true, onFailure: expect.any(Function) });
    expect(openaiCompat).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:8000",
      label: "vl",
      apiKey: undefined,
      onFailure: expect.any(Function),
      onRawModels: expect.any(Function),
    });
  });

  it("passes the resolved auth-profile key to openai-compatible discovery", async () => {
    const ollama = vi.fn(async () => []);
    const openaiCompat = vi.fn(async () => [model("m")]);
    await refreshProviderDiscovery({
      discover: { ollama, openaiCompat },
      providers: [rec({ id: "vllm" })],
      resolveApiKeys: () => ({ vllm: { apiKey: "sk-vllm-secret", profileId: "vllm:default" } }), // pragma: allowlist secret
      now: 1,
    });
    expect(openaiCompat).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:8000",
      label: "vllm",
      apiKey: "sk-vllm-secret", // pragma: allowlist secret
      onFailure: expect.any(Function),
      onRawModels: expect.any(Function),
    });
  });

  it("does not pass a key to ollama discovery (local, keyless)", async () => {
    const ollama = vi.fn(async () => [model("o")]);
    const openaiCompat = vi.fn(async () => []);
    await refreshProviderDiscovery({
      discover: { ollama, openaiCompat },
      providers: [rec({ id: "ollama", type: "ollama", api: "ollama", baseUrl: "http://h:11434" })],
      resolveApiKeys: () => ({ ollama: { apiKey: "should-be-ignored" } }),
      now: 1,
    });
    expect(ollama).toHaveBeenCalledWith("http://h:11434", { quiet: true, onFailure: expect.any(Function) });
  });

  it("keeps the prior snapshot when a later fetch returns nothing (fail-open)", async () => {
    const good: DiscoverFns = {
      ollama: vi.fn(async () => []),
      openaiCompat: vi.fn(async () => [model("v1")]),
    };
    await refreshProviderDiscovery({ discover: good, providers: [rec({ id: "vllm" })], now: 1 });
    expect(getDiscoveredModels("vllm").map((m) => m.id)).toEqual(["v1"]);

    // A failing/empty refresh must NOT clear the good snapshot.
    const empty: DiscoverFns = {
      ollama: vi.fn(async () => []),
      openaiCompat: vi.fn(async () => {
        throw new Error("endpoint down");
      }),
    };
    await refreshProviderDiscovery({ discover: empty, providers: [rec({ id: "vllm" })], now: 2 });
    expect(getDiscoveredModels("vllm").map((m) => m.id)).toEqual(["v1"]);
  });

  // ── Refused-credential back-off (shakedown F4) ────────────────────────────
  // On tenant-1a2b3c4e `moonshot-kimi-api` answered 401 to a discovery fetch every
  // 30-40 seconds for a whole run: the refresh caches only a non-empty result,
  // so a refused provider stayed permanently "uncached" and the short cold-cache
  // window re-fetched it for ever. These pin the bound, not the log line.

  /** A provider that always refuses the key it is given. */
  const refusing = (status = 401) => {
    const openaiCompat = vi.fn(async (params: { onFailure?: (f: unknown) => void }) => {
      params.onFailure?.({
        kind: status === 401 || status === 403 ? "auth" : "http",
        status,
        detail: `HTTP ${status}`,
      });
      return [] as ModelDefinitionConfig[];
    });
    return { discover: { ollama: vi.fn(async () => []), openaiCompat } as unknown as DiscoverFns, openaiCompat };
  };

  it("does not re-fetch a refused provider inside the back-off window", async () => {
    const { discover, openaiCompat } = refusing();
    const providers = [rec({ id: "kimi" })];
    await refreshProviderDiscovery({ discover, providers, now: 0 });
    expect(openaiCompat).toHaveBeenCalledTimes(1);

    // The shakedown's cadence: another attempt half a minute later, and another.
    await refreshProviderDiscovery({ discover, providers, now: 20_000 });
    await refreshProviderDiscovery({ discover, providers, now: 29_999 });
    expect(openaiCompat).toHaveBeenCalledTimes(1);
  });

  it("grows the wait with each refusal and caps it", async () => {
    const { discover, openaiCompat } = refusing();
    const providers = [rec({ id: "kimi" })];
    await refreshProviderDiscovery({ discover, providers, now: 0 });
    await refreshProviderDiscovery({ discover, providers, now: 30_000 }); // 2nd: window was 30s
    expect(openaiCompat).toHaveBeenCalledTimes(2);
    await refreshProviderDiscovery({ discover, providers, now: 59_999 }); // 2nd window is 60s
    expect(openaiCompat).toHaveBeenCalledTimes(2);
    await refreshProviderDiscovery({ discover, providers, now: 90_000 });
    expect(openaiCompat).toHaveBeenCalledTimes(3);

    // Ceiling: half an hour, however many refusals have stacked up.
    let now = 90_000;
    for (let i = 0; i < 12; i++) {
      now += 30 * 60_000;
      await refreshProviderDiscovery({ discover, providers, now });
    }
    const calls = openaiCompat.mock.calls.length;
    await refreshProviderDiscovery({ discover, providers, now: now + 30 * 60_000 });
    expect(openaiCompat.mock.calls.length).toBe(calls + 1);
  });

  it("emits exactly one refusal notice per episode, naming the account", async () => {
    const seen: ProviderCredentialRefusedEvent[] = [];
    setProviderCredentialRefusedSink((event) => seen.push(event));
    try {
      const { discover } = refusing();
      const providers = [rec({ id: "moonshot-kimi-api" })];
      const keys = () => ({ "moonshot-kimi-api": { apiKey: "k", profileId: "moonshot-kimi-api:default" } });
      await refreshProviderDiscovery({ discover, providers, resolveApiKeys: keys, now: 0 });
      await refreshProviderDiscovery({ discover, providers, resolveApiKeys: keys, now: 30_000 });
      await refreshProviderDiscovery({ discover, providers, resolveApiKeys: keys, now: 90_000 });
      expect(seen).toEqual([{ providerId: "moonshot-kimi-api", profileId: "moonshot-kimi-api:default", status: 401 }]);
    } finally {
      setProviderCredentialRefusedSink(null);
    }
  });

  it("resumes at once on a credential change or a manual refresh", async () => {
    const { discover, openaiCompat } = refusing();
    const providers = [rec({ id: "kimi" })];
    await refreshProviderDiscovery({ discover, providers, now: 0 });
    expect(openaiCompat).toHaveBeenCalledTimes(1);

    clearProviderDiscoveryBackoff("kimi");
    await refreshProviderDiscovery({ discover, providers, now: 1 });
    expect(openaiCompat).toHaveBeenCalledTimes(2);
  });

  it("a success clears the back-off and its ladder", async () => {
    const { discover, openaiCompat } = refusing();
    const providers = [rec({ id: "kimi" })];
    await refreshProviderDiscovery({ discover, providers, now: 0 });
    await refreshProviderDiscovery({ discover, providers, now: 30_000 });
    expect(openaiCompat).toHaveBeenCalledTimes(2);

    const ok: DiscoverFns = { ollama: vi.fn(async () => []), openaiCompat: vi.fn(async () => [model("k1")]) };
    await refreshProviderDiscovery({ discover: ok, providers, now: 90_000 });
    expect(getDiscoveredModels("kimi").map((m) => m.id)).toEqual(["k1"]);

    // Back at the bottom of the ladder: one refusal, then 30s of quiet.
    await refreshProviderDiscovery({ discover, providers, now: 91_000 });
    expect(openaiCompat).toHaveBeenCalledTimes(3);
    await refreshProviderDiscovery({ discover, providers, now: 120_000 });
    expect(openaiCompat).toHaveBeenCalledTimes(3);
  });

  it("says the credential was refused at warn, naming the provider, not only at debug", async () => {
    const { discover } = refusing();
    await refreshProviderDiscovery({
      discover,
      providers: [rec({ id: "moonshot-kimi-api" })],
      resolveApiKeys: () => ({ "moonshot-kimi-api": { apiKey: "k", profileId: "moonshot-kimi-api:default" } }),
      now: 0,
    });
    const warned = logMocks.warn.mock.calls.map((call) => String(call[0]));
    expect(warned.some((line) => line.includes("moonshot-kimi-api") && /refused/iu.test(line))).toBe(true);
    expect(logMocks.debug).not.toHaveBeenCalled();
  });

  it("a key corrected outside the provider RPCs still resumes at the ceiling, with no restart", async () => {
    // The operator can mend a key by a route that never reaches providers.set or
    // providers.connect -- rotating the catalogue key, editing the vault item.
    // Nothing then clears the back-off, so the ceiling is the guarantee: the
    // ladder is bounded, so discovery always asks again on its own, and a
    // gateway restart is never the way out of it.
    const { discover, openaiCompat } = refusing();
    const providers = [rec({ id: "kimi" })];
    let now = 0;
    for (let i = 0; i < 10; i++) {
      await refreshProviderDiscovery({ discover, providers, now });
      now += 30 * 60_000;
    }
    const attemptsWhileRefused = openaiCompat.mock.calls.length;
    expect(attemptsWhileRefused).toBeGreaterThan(0);

    const mended: DiscoverFns = { ollama: vi.fn(async () => []), openaiCompat: vi.fn(async () => [model("k-new")]) };
    await refreshProviderDiscovery({ discover: mended, providers, now });
    expect(getDiscoveredModels("kimi").map((m) => m.id)).toEqual(["k-new"]);
    // And the ladder is gone with it: the very next refresh is not skipped.
    await refreshProviderDiscovery({ discover: mended, providers, now: now + 1 });
    expect(mended.openaiCompat).toHaveBeenCalledTimes(2);
  });

  // ── A keyless endpoint that wants a key (#881) ────────────────────────────
  // A custom provider added with only its URL is asked with no Authorization
  // header. Its 401 refused no credential, so it must not read as one.

  const KEY = () => ({ "moonshot-kimi-api": { apiKey: "k", profileId: "moonshot-kimi-api:default" } });

  it("reads a 401 to a request that carried no key as a key the endpoint needs, with no refused notice", async () => {
    const seen: ProviderCredentialRefusedEvent[] = [];
    setProviderCredentialRefusedSink((event) => seen.push(event));
    try {
      const { discover, openaiCompat } = refusing();
      const providers = [rec({ id: "keyless-box" })];
      // No key resolves for it: the fetch goes without one.
      await refreshProviderDiscovery({ discover, providers, resolveApiKeys: () => ({}), now: 0 });
      expect(openaiCompat.mock.calls[0]?.[0]).toMatchObject({ apiKey: undefined });
      expect(seen).toEqual([]);
      expect(providerDiscoveryNeedsKey("keyless-box")).toBe(true);

      const warned = logMocks.warn.mock.calls.map((call) => String(call[0]));
      expect(warned.some((line) => /refused/iu.test(line))).toBe(false);
      expect(warned.filter((line) => line.includes("keyless-box") && line.includes("asks for a key"))).toHaveLength(1);

      // Still backed off, and said once per episode, not once per attempt.
      await refreshProviderDiscovery({ discover, providers, resolveApiKeys: () => ({}), now: 20_000 });
      expect(openaiCompat).toHaveBeenCalledTimes(1);
      await refreshProviderDiscovery({ discover, providers, resolveApiKeys: () => ({}), now: 30_000 });
      expect(openaiCompat).toHaveBeenCalledTimes(2);
      expect(logMocks.warn).toHaveBeenCalledTimes(1);
      expect(seen).toEqual([]);
    } finally {
      setProviderCredentialRefusedSink(null);
    }
  });

  it("reads an Ollama endpoint's 401 the same way, since its discovery never sends a key", async () => {
    const seen: ProviderCredentialRefusedEvent[] = [];
    setProviderCredentialRefusedSink((event) => seen.push(event));
    try {
      const ollama = vi.fn(async (_baseUrl?: string, opts?: { onFailure?: (f: unknown) => void }) => {
        opts?.onFailure?.({ kind: "auth", status: 401, detail: "HTTP 401" });
        return [] as ModelDefinitionConfig[];
      });
      const discover = { ollama, openaiCompat: vi.fn(async () => []) } as unknown as DiscoverFns;
      const providers = [rec({ id: "proxied-ollama", type: "ollama", api: "ollama" })];
      // Even with a stored key, the Ollama fetch carries none, so nothing was refused.
      const keys = () => ({ "proxied-ollama": { apiKey: "k", profileId: "proxied-ollama:default" } });
      await refreshProviderDiscovery({ discover, providers, resolveApiKeys: keys, now: 0 });
      expect(seen).toEqual([]);
      expect(providerDiscoveryNeedsKey("proxied-ollama")).toBe(true);
    } finally {
      setProviderCredentialRefusedSink(null);
    }
  });

  it("keeps a refused stored key on the refused path, never as a key the endpoint needs", async () => {
    const seen: ProviderCredentialRefusedEvent[] = [];
    setProviderCredentialRefusedSink((event) => seen.push(event));
    try {
      const { discover } = refusing();
      const providers = [rec({ id: "moonshot-kimi-api" })];
      await refreshProviderDiscovery({ discover, providers, resolveApiKeys: KEY, now: 0 });
      expect(seen).toEqual([{ providerId: "moonshot-kimi-api", profileId: "moonshot-kimi-api:default", status: 401 }]);
      expect(providerDiscoveryNeedsKey("moonshot-kimi-api")).toBe(false);
      const warned = logMocks.warn.mock.calls.map((call) => String(call[0]));
      expect(warned.some((line) => line.includes("refused the stored credential"))).toBe(true);
      expect(warned.some((line) => line.includes("asks for a key"))).toBe(false);
    } finally {
      setProviderCredentialRefusedSink(null);
    }
  });

  it("gives a key added later and refused its notice, although the keyless episode already logged", async () => {
    const seen: ProviderCredentialRefusedEvent[] = [];
    setProviderCredentialRefusedSink((event) => seen.push(event));
    try {
      const { discover } = refusing();
      const providers = [rec({ id: "moonshot-kimi-api" })];
      await refreshProviderDiscovery({ discover, providers, resolveApiKeys: () => ({}), now: 0 });
      expect(seen).toEqual([]);
      // A key arrives by a route that clears nothing (the ceiling is the way back), and is refused.
      await refreshProviderDiscovery({ discover, providers, resolveApiKeys: KEY, now: 30 * 60_000 });
      expect(seen).toEqual([{ providerId: "moonshot-kimi-api", profileId: "moonshot-kimi-api:default", status: 401 }]);
      expect(providerDiscoveryNeedsKey("moonshot-kimi-api")).toBe(false);
    } finally {
      setProviderCredentialRefusedSink(null);
    }
  });

  it("clears the need for a key on a success and on an operator change", async () => {
    const { discover } = refusing();
    const providers = [rec({ id: "keyless-box" })];
    await refreshProviderDiscovery({ discover, providers, resolveApiKeys: () => ({}), now: 0 });
    expect(providerDiscoveryNeedsKey("keyless-box")).toBe(true);
    clearProviderDiscoveryBackoff("keyless-box");
    expect(providerDiscoveryNeedsKey("keyless-box")).toBe(false);

    await refreshProviderDiscovery({ discover, providers, resolveApiKeys: () => ({}), now: 1 });
    expect(providerDiscoveryNeedsKey("keyless-box")).toBe(true);
    const ok: DiscoverFns = { ollama: vi.fn(async () => []), openaiCompat: vi.fn(async () => [model("m1")]) };
    await refreshProviderDiscovery({ discover: ok, providers, now: 60_000 });
    expect(providerDiscoveryNeedsKey("keyless-box")).toBe(false);
  });

  it("does NOT back off an endpoint that simply answers an empty list", async () => {
    // The control that says the back-off keys on a reported failure, not on an
    // empty result -- an endpoint with no models keeps today's cadence exactly.
    const openaiCompat = vi.fn(async () => [] as ModelDefinitionConfig[]);
    const discover: DiscoverFns = { ollama: vi.fn(async () => []), openaiCompat };
    const providers = [rec({ id: "empty-box" })];
    await refreshProviderDiscovery({ discover, providers, now: 0 });
    await refreshProviderDiscovery({ discover, providers, now: 1 });
    expect(openaiCompat).toHaveBeenCalledTimes(2);
  });

  it("resetDiscoveryCacheForTests clears the cache", async () => {
    await refreshProviderDiscovery({
      discover: { ollama: vi.fn(async () => []), openaiCompat: vi.fn(async () => [model("x")]) },
      providers: [rec({ id: "p" })],
      now: 1,
    });
    expect(getDiscoveredModels("p")).toHaveLength(1);
    resetDiscoveryCacheForTests();
    expect(getDiscoveredModels("p")).toEqual([]);
  });
});

describe("a discovery refresh reports a catalogue change only when the list changed (T-1207)", () => {
  const box = rec({ id: "vllm-box" });
  const listOf = (ids: string[]): DiscoverFns => ({
    ollama: async () => ids.map(model),
    openaiCompat: async ({ onRawModels }) => {
      onRawModels?.(ids.map((id) => ({ id, ownedBy: "vllm" })));
      return ids.map(model);
    },
  });

  it("emits once for the first landing, never for the same list again, and again when it changes", async () => {
    const events: string[] = [];
    setCatalogChangedSink((reason) => events.push(reason));
    try {
      const ids = Array.from({ length: 200 }, (_, i) => `m-${i}`);
      // Each refresh after the 5-minute window lands the same list: every one of these used to reset the catalogue and
      // make every open UI refetch.
      for (const now of [1_000, 400_000, 800_000]) {
        await refreshProviderDiscovery({ discover: listOf(ids), providers: [box], resolveApiKeys: () => ({}), now });
      }
      expect(events).toEqual(["discovery"]);

      await refreshProviderDiscovery({
        discover: listOf([...ids, "m-new"]),
        providers: [box],
        resolveApiKeys: () => ({}),
        now: 1_200_000,
      });
      expect(events).toEqual(["discovery", "discovery"]);
      expect(getDiscoveredModels("vllm-box").map((m) => m.id)).toContain("m-new");

      // A changed field on a listed model is a change too, not only a changed id.
      const resized: DiscoverFns = {
        ollama: async () => [],
        openaiCompat: async () => [...ids, "m-new"].map((id) => ({ ...model(id), contextWindow: 16_384 })),
      };
      await refreshProviderDiscovery({
        discover: resized,
        providers: [box],
        resolveApiKeys: () => ({}),
        now: 1_600_000,
      });
      expect(events).toHaveLength(3);
    } finally {
      setCatalogChangedSink(null);
    }
  });

  it("the same list in a new order is no change, and a removed model still is", async () => {
    const events: string[] = [];
    setCatalogChangedSink((reason) => events.push(reason));
    try {
      const ids = Array.from({ length: 200 }, (_, i) => `m-${i}`);
      // CLIProxyAPI lists from a Go map: the same models come back reshuffled after any change in its registry.
      const shuffled = ids.map((id, i) => ids[(i * 7) % ids.length] ?? id);
      expect(new Set(shuffled).size).toBe(ids.length);
      await refreshProviderDiscovery({ discover: listOf(ids), providers: [box], resolveApiKeys: () => ({}), now: 1 });
      await refreshProviderDiscovery({
        discover: listOf(shuffled),
        providers: [box],
        resolveApiKeys: () => ({}),
        now: 400_000,
      });
      await refreshProviderDiscovery({
        discover: listOf(shuffled.toReversed()),
        providers: [box],
        resolveApiKeys: () => ({}),
        now: 800_000,
      });
      expect(events).toEqual(["discovery"]);

      await refreshProviderDiscovery({
        discover: listOf(shuffled.slice(1)),
        providers: [box],
        resolveApiKeys: () => ({}),
        now: 1_200_000,
      });
      expect(events).toEqual(["discovery", "discovery"]);
    } finally {
      setCatalogChangedSink(null);
    }
  });

  it("a refresh that fails keeps the list and reports no change", async () => {
    const events: string[] = [];
    setCatalogChangedSink((reason) => events.push(reason));
    try {
      await refreshProviderDiscovery({ discover: listOf(["a"]), providers: [box], resolveApiKeys: () => ({}), now: 1 });
      await refreshProviderDiscovery({
        discover: { ollama: async () => [], openaiCompat: async () => [] },
        providers: [box],
        resolveApiKeys: () => ({}),
        now: 400_000,
      });
      expect(events).toEqual(["discovery"]);
      expect(getDiscoveredModels("vllm-box").map((m) => m.id)).toEqual(["a"]);
    } finally {
      setCatalogChangedSink(null);
    }
  });
});

describe("provider discovery skips curated providers", () => {
  const CURATED_ID = "player-one-fixture-curated-connection";

  afterEach(() => {
    delete KNOWN_PROVIDERS[CURATED_ID];
    storeMocks.records = [];
  });

  it("never polls a curated provider whose stored record still says discovery, and still polls a custom one", async () => {
    KNOWN_PROVIDERS[CURATED_ID] = {
      id: CURATED_ID,
      displayName: "Fixture curated connection",
      type: "openai_compat",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8000",
      curated: true,
    };
    storeMocks.records = [rec({ id: CURATED_ID }), rec({ id: "vllm-box" })];
    const openaiCompat = vi.fn(async () => [model("listed")]);
    await refreshProviderDiscovery({ discover: { ollama: vi.fn(async () => []), openaiCompat }, now: 1000 });
    expect(openaiCompat).toHaveBeenCalledTimes(1);
    expect(openaiCompat).toHaveBeenCalledWith(expect.objectContaining({ label: "vllm-box" }));
    expect(getDiscoveredModels(CURATED_ID)).toEqual([]);
    expect(getDiscoveredModels("vllm-box").map((m) => m.id)).toEqual(["listed"]);
  });
});

describe("a CLIProxyAPI router's per-account prefixed copies (router full integration S4)", () => {
  const listed = ["claude-opus-5-5", "a1/claude-opus-5-5", "a2/claude-opus-5-5", "gpt-6-sol", "a2/gpt-6-sol"];
  const discover: DiscoverFns = {
    ollama: async () => [],
    openaiCompat: async ({ onRawModels }) => {
      onRawModels?.(listed.map((id) => ({ id, ownedBy: "anthropic" })));
      return listed.map((id) => model(id));
    },
  };

  it("keeps one row per model in a CLIProxyAPI router's cached list, raw rows too", async () => {
    const adapterStub: VirtualAccountAdapter = {
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({
        provider: "anthropic",
        displayName: "Anthropic",
        windows: [],
      }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: true,
        reason: "stub",
        trace: { connectionProfileId: "cliproxy:default" },
      }),
      connectionHealth: () => ({ healthy: true }),
      filterDiscoveredModels: <T extends { id: string }>(rows: readonly T[]): T[] => {
        const plain = new Set(rows.map((r) => r.id));
        return rows.filter((r) => {
          const slash = r.id.indexOf("/");
          return slash < 0 || !plain.has(r.id.slice(slash + 1));
        });
      },
    };
    registerVirtualAccountAdapter(adapterStub);
    try {
      await refreshProviderDiscovery({
        discover,
        providers: [rec({ id: "cliproxy", type: "cliproxy" }), rec({ id: "vllm-box" })],
        readManagement: async () => undefined,
        now: 1,
      });
      expect(getDiscoveredModels("cliproxy").map((row) => row.id)).toEqual(["claude-opus-5-5", "gpt-6-sol"]);
      expect(getDiscoveredRawModels("cliproxy").map((row) => row.id)).toEqual(["claude-opus-5-5", "gpt-6-sol"]);
      // Another router's slashes mean what that router says: its list is kept as it came.
      expect(getDiscoveredModels("vllm-box").map((row) => row.id)).toEqual(listed);
    } finally {
      clearVirtualAccountAdaptersForTests();
    }
  });
});

describe("the router's management view rides the discovery pass (router plan v2, B-2)", () => {
  const VIEW = { observedAt: 1, accounts: [] };
  const discover: DiscoverFns = { ollama: async () => [], openaiCompat: async () => [model("claude-haiku-5-5")] };

  it("reads it for a CLIProxyAPI router whose models landed, and for no other provider", async () => {
    const readManagement = vi.fn(async (_id: string) => VIEW);
    await refreshProviderDiscovery({
      discover,
      providers: [
        rec({ id: "cliproxy", type: "cliproxy" }),
        rec({ id: "router-b", type: "cliproxy" }),
        rec({ id: "vllm-box" }),
      ],
      readManagement,
      now: 1,
    });
    expect(readManagement.mock.calls.map(([id]) => id)).toEqual(["cliproxy", "router-b"]);
  });

  it("syncs each router's derived accounts when management read succeeds and skips failed reads", async () => {
    const syncDerived = vi.fn(async (_id: string, _view: unknown) => {});
    await refreshProviderDiscovery({
      discover,
      providers: [
        rec({ id: "cliproxy", type: "cliproxy" }),
        rec({ id: "router-b", type: "cliproxy" }),
        rec({ id: "vllm-box" }),
      ],
      readManagement: async (id) => (id === "cliproxy" ? VIEW : undefined),
      syncDerived,
      now: 1,
    });
    expect(syncDerived.mock.calls).toEqual([["cliproxy", VIEW]]);
  });

  it("keeps discovering when the derived-accounts sync throws", async () => {
    await refreshProviderDiscovery({
      discover,
      providers: [rec({ id: "cliproxy", type: "cliproxy" })],
      readManagement: async () => VIEW,
      syncDerived: async () => {
        throw new Error("store locked");
      },
      now: 1,
    });
    expect(getDiscoveredModels("cliproxy").map((row) => row.id)).toEqual(["claude-haiku-5-5"]);
  });

  it("keeps discovered models when management read fails or throws", async () => {
    await refreshProviderDiscovery({
      discover,
      providers: [rec({ id: "cliproxy", type: "cliproxy" }), rec({ id: "router-b", type: "cliproxy" })],
      readManagement: async (id) => {
        if (id === "router-b") {
          throw new Error("boom");
        }
        return undefined;
      },
      now: 1,
    });
    expect(getDiscoveredModels("router-b").map((m) => m.id)).toEqual(["claude-haiku-5-5"]);
  });

  it("reads nothing when the router's model list didn't land", async () => {
    const readManagement = vi.fn(async (_id: string) => undefined);
    await refreshProviderDiscovery({
      discover: { ollama: async () => [], openaiCompat: async () => [] },
      providers: [rec({ id: "cliproxy", type: "cliproxy" })],
      readManagement,
      now: 1,
    });
    expect(readManagement).not.toHaveBeenCalled();
  });

  it("runs autoName after readManagement and hands the named view to syncDerived", async () => {
    const NAMED = { observedAt: 2, accounts: [] };
    const order: string[] = [];
    const syncDerived = vi.fn(async (_id: string, _view: unknown) => {
      order.push("syncDerived");
    });
    await refreshProviderDiscovery({
      discover,
      providers: [rec({ id: "cliproxy", type: "cliproxy" })],
      readManagement: async () => {
        order.push("readManagement");
        return VIEW;
      },
      autoName: async (_id, view) => {
        order.push("autoName");
        expect(view).toBe(VIEW);
        return NAMED;
      },
      syncDerived,
      now: 1,
    });
    expect(order).toEqual(["readManagement", "autoName", "syncDerived"]);
    expect(syncDerived).toHaveBeenCalledWith("cliproxy", NAMED);
  });

  it("keeps the read view and continues syncing when autoName throws", async () => {
    const syncDerived = vi.fn(async (_id: string, _view: unknown) => {});
    await refreshProviderDiscovery({
      discover,
      providers: [rec({ id: "cliproxy", type: "cliproxy" })],
      readManagement: async () => VIEW,
      autoName: async () => {
        throw new Error("naming failed");
      },
      syncDerived,
      now: 1,
    });
    expect(syncDerived).toHaveBeenCalledWith("cliproxy", VIEW);
  });

  it("refreshProviderDiscoveryNow({ force: true }) passes force to readManagement, runs autoName + syncDerived, and emits catalogChanged", async () => {
    const events: string[] = [];
    setCatalogChangedSink((reason) => events.push(reason));
    try {
      const AFTER_ADD = {
        observedAt: 2,
        accounts: [
          {
            ref: "a1b2c3d4e5f60718",
            type: "antigravity",
            signIn: true,
            label: "d2@example.com",
            disabled: false,
            unavailable: false,
            requiresSignIn: false,
            quotaBlocked: false,
            cooldowns: [],
            prefix: "a8",
            models: [{ id: "gemini-3-pro", ownedBy: "google" }],
          },
        ],
      };
      const readManagement = vi.fn(async (_id: string, _opts?: { force?: boolean }) => VIEW);
      const autoName = vi.fn(async () => AFTER_ADD);
      const syncDerived = vi.fn(async () => {});

      await refreshProviderDiscoveryNow({
        providerIds: ["cliproxy"],
        force: true,
        discover,
        providers: [rec({ id: "cliproxy", type: "cliproxy" })],
        readManagement,
        autoName,
        syncDerived,
        now: 100,
      });

      expect(readManagement).toHaveBeenCalledWith("cliproxy", { force: true });
      expect(autoName).toHaveBeenCalledWith("cliproxy", VIEW);
      expect(syncDerived).toHaveBeenCalledWith("cliproxy", AFTER_ADD);
      expect(events).toEqual(["discovery"]);
    } finally {
      setCatalogChangedSink(null);
    }
  });

  it("refreshProviderDiscoveryNow({ force: true }) keeps at most one refresh in flight under concurrent bursts", async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let active = 0;
    let maxConcurrent = 0;
    let calls = 0;
    const slowDiscover = {
      ollama: async () => [],
      openaiCompat: async () => {
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        calls += 1;
        const callNum = calls;
        try {
          if (callNum === 1) {
            await firstGate;
          } else {
            await secondGate;
          }
          return [model("claude-haiku-5-5")];
        } finally {
          active -= 1;
        }
      },
    };
    const readManagement = vi.fn(async () => VIEW);
    const provider = rec({ id: "cliproxy", type: "cliproxy" });

    const p1 = refreshProviderDiscoveryNow({
      providerIds: ["cliproxy"],
      force: true,
      discover: slowDiscover,
      providers: [provider],
      readManagement,
      now: 100,
    });
    const p2 = refreshProviderDiscoveryNow({
      providerIds: ["cliproxy"],
      force: true,
      discover: slowDiscover,
      providers: [provider],
      readManagement,
      now: 101,
    });
    const p3 = refreshProviderDiscoveryNow({
      providerIds: ["cliproxy"],
      force: true,
      discover: slowDiscover,
      providers: [provider],
      readManagement,
      now: 102,
    });

    releaseFirst();
    await p1;
    await vi.waitFor(() => expect(calls).toBe(2));
    releaseSecond();
    await Promise.all([p2, p3]);

    expect(maxConcurrent).toBe(1);
    expect(calls).toBe(2);
    expect(readManagement).toHaveBeenCalledTimes(2);
    expect(readManagement).toHaveBeenNthCalledWith(1, "cliproxy", { force: true });
    expect(readManagement).toHaveBeenNthCalledWith(2, "cliproxy", { force: true });
  });

  it("keeps the previous good management view on models>0 forced failure and reports read: failed (review P2-1 + P3-1)", async () => {
    const GOOD_VIEW = {
      observedAt: 100,
      accounts: [
        {
          ref: "a1b2c3d4e5f60718",
          type: "antigravity",
          signIn: true,
          label: "d2@example.com",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          prefix: "a8",
          models: [{ id: "gemini-3-pro", ownedBy: "google" }],
        },
      ],
    };
    const provider = rec({ id: "cliproxy", type: "cliproxy" });
    const syncDerived = vi.fn(async () => {});

    // 1. Seed a good view via a successful forced sync.
    const okRes = await syncRouterProviderDiscoveryNow("cliproxy", {
      discover,
      providers: [provider],
      readManagement: async () => GOOD_VIEW,
      syncDerived,
      now: 100,
    });
    expect(okRes).toEqual({ read: "ok" });
    expect(syncDerived).toHaveBeenCalledTimes(1);

    // 2. Subsequent forced sync where /v1/models returns models>0 but management read fails:
    //    must skip syncDerived(undefined) and report read: "failed".
    const failRes = await syncRouterProviderDiscoveryNow("cliproxy", {
      discover,
      providers: [provider],
      readManagement: async () => undefined,
      syncDerived,
      now: 200,
    });
    expect(failRes).toEqual({ read: "failed" });
    expect(syncDerived).toHaveBeenCalledTimes(1);
  });

  it("syncRouterProviderBackground reuses the sync path, respects the read floor, and keeps the last good view on failure", async () => {
    const GOOD_VIEW: RouterManagementView = {
      observedAt: 100,
      accounts: [
        {
          ref: "a1b2c3d4e5f60718",
          type: "antigravity",
          signIn: true,
          label: "d2@example.com",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          prefix: "a8",
          models: [{ id: "gemini-3-pro", ownedBy: "google" }],
        },
      ],
    };
    const provider = rec({ id: "cliproxy", type: "cliproxy" });
    const discoverSpy = {
      ollama: vi.fn(async () => []),
      openaiCompat: vi.fn(async () => [model("claude-haiku-5-5")]),
    };
    const autoName = vi.fn(async (_id: string, view: RouterManagementView | undefined) => view);
    const syncDerived = vi.fn(async () => {});

    // 1. Inside the 5-minute floor: skipped completely (no /v1/models, no management read).
    const skipped = await syncRouterProviderBackground("cliproxy", {
      discover: discoverSpy,
      providers: [provider],
      isWithinFloor: () => true,
      readManagement: async () => GOOD_VIEW,
      autoName,
      syncDerived,
      now: 100,
    });
    expect(skipped).toEqual({ read: "skipped" });
    expect(discoverSpy.openaiCompat).not.toHaveBeenCalled();
    expect(syncDerived).not.toHaveBeenCalled();

    // 2. Outside the floor: runs unforced discovery + autoName + syncDerived.
    const readManagement = vi.fn(async (_id: string, _opts?: { force?: boolean }) => GOOD_VIEW);
    const okRes = await syncRouterProviderBackground("cliproxy", {
      discover: discoverSpy,
      providers: [provider],
      isWithinFloor: () => false,
      readManagement,
      autoName,
      syncDerived,
      now: 200,
    });
    expect(okRes).toEqual({ read: "ok" });
    expect(readManagement).toHaveBeenCalledWith("cliproxy");
    expect(autoName).toHaveBeenCalledWith("cliproxy", GOOD_VIEW);
    expect(syncDerived).toHaveBeenCalledWith("cliproxy", GOOD_VIEW);

    // 3. Subsequent background read where management read fails skips syncDerived.
    const failRes = await syncRouterProviderBackground("cliproxy", {
      discover: discoverSpy,
      providers: [provider],
      isWithinFloor: () => false,
      readManagement: async () => undefined,
      autoName,
      syncDerived,
      now: 300,
    });
    expect(failRes).toEqual({ read: "failed" });
    expect(syncDerived).toHaveBeenCalledTimes(1);
  });

  it("syncRouterProviderBackground syncs on 0 models when management succeeds and reports failed when it fails", async () => {
    const EMPTY_MODELS = { ollama: async () => [], openaiCompat: async () => [] };
    const provider = rec({ id: "cliproxy", type: "cliproxy" });
    const syncDerived = vi.fn(async () => {});
    const events: string[] = [];
    setCatalogChangedSink((reason) => events.push(reason));
    try {
      const okRes = await syncRouterProviderBackground("cliproxy", {
        discover: EMPTY_MODELS,
        providers: [provider],
        isWithinFloor: () => false,
        readManagement: async () => VIEW,
        syncDerived,
        now: 100,
      });
      expect(okRes).toEqual({ read: "ok" });
      expect(syncDerived).toHaveBeenCalledWith("cliproxy", VIEW);
      expect(events).toEqual(["discovery"]);

      const failRes = await syncRouterProviderBackground("cliproxy", {
        discover: EMPTY_MODELS,
        providers: [provider],
        isWithinFloor: () => false,
        readManagement: async () => undefined,
        syncDerived,
        now: 200,
      });
      expect(failRes).toEqual({ read: "failed" });
      expect(syncDerived).toHaveBeenCalledTimes(1);
    } finally {
      setCatalogChangedSink(null);
    }
  });

  it("syncRouterProviderDiscoveryNow runs management read even during client-key authRefused backoff (T-1210)", async () => {
    const provider = rec({ id: "cliproxy", type: "cliproxy" });
    const openaiCompat = vi.fn(async (opts: { onFailure?: (f: unknown) => void }) => {
      opts.onFailure?.({ kind: "auth", status: 401, detail: "HTTP 401" });
      return [] as ModelDefinitionConfig[];
    });
    const refusingDiscover = { ollama: vi.fn(async () => []), openaiCompat } as unknown as DiscoverFns;

    // 1. Client-key 401 puts cliproxy into authRefused backoff.
    await refreshProviderDiscovery({
      discover: refusingDiscover,
      providers: [provider],
      resolveApiKeys: () => ({ cliproxy: { apiKey: "bad-client-key", profileId: "cliproxy:default" } }), // secret-scan-ok: inert fixture
      now: 1_000,
    });
    expect(openaiCompat).toHaveBeenCalledTimes(1);
    expect(providerDiscoveryAuthFailure("cliproxy")).toBe("refused");

    // 2. Forced Sync during the backoff window must NOT spam /v1/models, yet MUST run readManagement + syncDerived.
    const readManagement = vi.fn(async () => VIEW);
    const syncDerived = vi.fn(async () => {});
    const okRes = await syncRouterProviderDiscoveryNow("cliproxy", {
      discover: refusingDiscover,
      providers: [provider],
      readManagement,
      syncDerived,
      now: 2_000,
    });
    expect(okRes).toEqual({ read: "ok" });
    expect(openaiCompat).toHaveBeenCalledTimes(1);
    expect(readManagement).toHaveBeenCalledWith("cliproxy", { force: true });
    expect(syncDerived).toHaveBeenCalledWith("cliproxy", VIEW);
    expect(providerDiscoveryAuthFailure("cliproxy")).toBe("refused");

    // 3. When management read also fails during client-key backoff, Sync reports read: "failed".
    const failRes = await syncRouterProviderDiscoveryNow("cliproxy", {
      discover: refusingDiscover,
      providers: [provider],
      readManagement: async () => undefined,
      syncDerived,
      now: 3_000,
    });
    expect(failRes).toEqual({ read: "failed" });
    expect(openaiCompat).toHaveBeenCalledTimes(1);
    expect(syncDerived).toHaveBeenCalledTimes(1);

    // 4. Clearing backoff clears providerDiscoveryAuthFailure too.
    clearProviderDiscoveryBackoff("cliproxy");
    expect(providerDiscoveryAuthFailure("cliproxy")).toBeUndefined();
  });

  it("syncRouterProviderDiscoveryNow still runs management read when /v1/models 401s on the forced pass itself", async () => {
    const provider = rec({ id: "cliproxy", type: "cliproxy" });
    const openaiCompat = vi.fn(async (opts: { onFailure?: (f: unknown) => void }) => {
      opts.onFailure?.({ kind: "auth", status: 401, detail: "HTTP 401" });
      return [] as ModelDefinitionConfig[];
    });
    const refusingDiscover = { ollama: vi.fn(async () => []), openaiCompat } as unknown as DiscoverFns;
    const readManagement = vi.fn(async () => VIEW);
    const syncDerived = vi.fn(async () => {});

    const res = await syncRouterProviderDiscoveryNow("cliproxy", {
      discover: refusingDiscover,
      providers: [provider],
      resolveApiKeys: () => ({ cliproxy: { apiKey: "bad-client-key", profileId: "cliproxy:default" } }), // secret-scan-ok: inert fixture
      readManagement,
      syncDerived,
      now: 1_000,
    });
    expect(res).toEqual({ read: "ok" });
    expect(openaiCompat).toHaveBeenCalledTimes(1);
    expect(readManagement).toHaveBeenCalledWith("cliproxy", { force: true });
    expect(syncDerived).toHaveBeenCalledWith("cliproxy", VIEW);
    expect(providerDiscoveryAuthFailure("cliproxy")).toBe("refused");
  });
});
