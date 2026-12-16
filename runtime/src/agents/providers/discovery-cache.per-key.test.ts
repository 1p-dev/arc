import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import type { ProviderDiscoveryFailure } from "../models-config.providers.discovery.js";

// T-1207 step 4: a router that lists `/v1/models` per client key (cpa-key-billing cuts the list to
// each key's routing rules, `internal/plugin/model_catalog.go` at v1.4.15) is discovered once per account, with that
// account's own key, and kept across restarts. Provider ids appear only here, in the test: the code reads manifests.

const storeMocks = vi.hoisted(() => ({ records: [] as ProviderRecord[] }));
vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  readProviders: () => storeMocks.records,
}));

import {
  type AccountKey,
  accountsOfProvider,
  type DiscoverFns,
  getDiscoveredModels,
  getDiscoveredRawModels,
  hasDiscoveredModelList,
  isDiscoverableProvider,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
} from "./discovery-cache.js";
import {
  setCatalogChangedSink,
  setProviderCredentialRefusedSink,
  type ProviderCredentialRefusedEvent,
} from "./events.js";
import { accountListsModel, resetAccountModelListsForTests } from "./router-account-lists.js";
import type { RouterManagementView } from "./router-provider.types.js";
import type { ProviderRecord } from "./store.js";

type RawRow = { id: string; owned_by: string };
const LIVE_LIST = JSON.parse(
  fs.readFileSync(
    path.join(import.meta.dirname, "router-model-map", "test-fixtures", "router-models-sample.json"),
    "utf8",
  ),
) as { data: RawRow[] };

const PER_KEY = "player-one-provider";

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
  type: over.type ?? over.id,
  baseUrl: "https://providers.1p.dev",
  api: "openai-completions",
  enabled: true,
  discovery: false,
  position: 0,
  ...over,
});

const KEY_A = "fixture-key-a"; // secret-scan-ok: inert fixture
const KEY_B = "fixture-key-b"; // secret-scan-ok: inert fixture

/** A router stub answering per key: each key gets its own rows; a key it doesn't know is refused. */
function perKeyRouter(lists: Record<string, string[]>, refused: readonly string[] = []) {
  const calls: Array<{ baseUrl: string; apiKey?: string }> = [];
  const redirects: Array<RequestRedirect | undefined> = [];
  const discover: DiscoverFns = {
    ollama: vi.fn(async () => []),
    openaiCompat: vi.fn(async (params) => {
      calls.push({ baseUrl: params.baseUrl, apiKey: params.apiKey }); // secret-scan-ok: a typed runtime value, not a literal
      redirects.push(params.redirect);
      if (params.apiKey && refused.includes(params.apiKey)) {
        params.onFailure?.({ kind: "auth", status: 401, detail: "HTTP 401" } as ProviderDiscoveryFailure);
        return [];
      }
      const ids = lists[params.apiKey ?? ""] ?? [];
      params.onRawModels?.(
        LIVE_LIST.data.filter((row) => ids.includes(row.id)).map((row) => ({ id: row.id, ownedBy: row.owned_by })),
      );
      return ids.map(model);
    }) as DiscoverFns["openaiCompat"],
  };
  return { discover, calls, redirects };
}

const ALL_IDS = LIVE_LIST.data.map((row) => row.id);
const WITHOUT_GROK = ALL_IDS.filter((id) => !id.startsWith("grok-"));

const accounts =
  (...entries: AccountKey[]) =>
  () => ({ [PER_KEY]: entries });

let refusals: ProviderCredentialRefusedEvent[] = [];

beforeEach(() => {
  refusals = [];
  setProviderCredentialRefusedSink((event) => {
    refusals.push(event);
  });
});

afterEach(() => {
  setProviderCredentialRefusedSink(null);
  resetDiscoveryCacheForTests();
  storeMocks.records = [];
});

describe("which routers are discovered", () => {
  it("a per-key router whatever its stored discovery flag (rows connect with it off)", () => {
    expect(isDiscoverableProvider(rec({ id: PER_KEY, discovery: false }))).toBe(true);
  });

  it("a router an operator took off discovery stays off: the stored flag still decides for it", () => {
    expect(isDiscoverableProvider(rec({ id: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", discovery: false }))).toBe(
      false,
    );
    expect(isDiscoverableProvider(rec({ id: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", discovery: true }))).toBe(
      true,
    );
  });

  it("a per-key router switched off is not", () => {
    expect(isDiscoverableProvider(rec({ id: PER_KEY, enabled: false }))).toBe(false);
  });
});

describe("a per-key router's live list", () => {
  it("is read at the router's root with each account's own key, and offers the union of what they list", async () => {
    const router = perKeyRouter({
      [KEY_A]: ["claude-opus-5-5", "gpt-6.2-sol"],
      [KEY_B]: ["claude-opus-5-5", "gemini-4-neon-xhigh"],
    });
    await refreshProviderDiscovery({
      discover: router.discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: accounts(
        { profileId: `${PER_KEY}:default`, apiKey: KEY_A },
        { profileId: `${PER_KEY}:team`, apiKey: KEY_B },
      ),
      now: 1000,
    });
    expect(router.calls).toEqual([
      { baseUrl: "https://providers.1p.dev/v1", apiKey: KEY_A },
      { baseUrl: "https://providers.1p.dev/v1", apiKey: KEY_B },
    ]);
    expect(getDiscoveredModels(PER_KEY).map((m) => m.id)).toEqual([
      "claude-opus-5-5",
      "gpt-6.2-sol",
      "gemini-4-neon-xhigh",
    ]);
    expect(getDiscoveredRawModels(PER_KEY).find((raw) => raw.id === "gemini-4-neon-xhigh")?.ownedBy).toBe(
      "antigravity",
    );
    expect(accountListsModel(`${PER_KEY}:default`, "gpt-6.2-sol")).toBe(true);
    expect(accountListsModel(`${PER_KEY}:team`, "gpt-6.2-sol")).toBe(false);
    expect(accountListsModel(`${PER_KEY}:other`, "gpt-6.2-sol")).toBeUndefined();
  });

  it("offers no Grok when no key's list has it", async () => {
    const router = perKeyRouter({ [KEY_A]: WITHOUT_GROK });
    await refreshProviderDiscovery({
      discover: router.discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: accounts({ profileId: `${PER_KEY}:default`, apiKey: KEY_A }),
      now: 1000,
    });
    const ids = getDiscoveredModels(PER_KEY).map((m) => m.id);
    expect(ids).toHaveLength(WITHOUT_GROK.length);
    expect(ids.filter((id) => id.startsWith("grok-"))).toEqual([]);
  });

  it("one key's refusal backs off and is reported on that account alone; the other key still lists", async () => {
    const router = perKeyRouter({ [KEY_B]: ["claude-sonnet-5-5"] }, [KEY_A]);
    const run = (now: number) =>
      refreshProviderDiscovery({
        discover: router.discover,
        providers: [rec({ id: PER_KEY })],
        resolveAccountKeys: accounts(
          { profileId: `${PER_KEY}:default`, apiKey: KEY_A },
          { profileId: `${PER_KEY}:team`, apiKey: KEY_B },
        ),
        now,
      });
    await run(1000);
    expect(getDiscoveredModels(PER_KEY).map((m) => m.id)).toEqual(["claude-sonnet-5-5"]);
    expect(refusals).toEqual([expect.objectContaining({ providerId: PER_KEY, profileId: `${PER_KEY}:default` })]);
    router.calls.length = 0;
    await run(2000);
    // The refused key is inside its back-off; the other key is asked again.
    expect(router.calls.map((call) => call.apiKey)).toEqual([KEY_B]);
    expect(refusals).toHaveLength(1);
  });

  it("an account that has gone loses its list", async () => {
    const router = perKeyRouter({ [KEY_A]: ["claude-opus-5-5"], [KEY_B]: ["gpt-6-luna"] });
    const both = accounts(
      { profileId: `${PER_KEY}:default`, apiKey: KEY_A },
      { profileId: `${PER_KEY}:team`, apiKey: KEY_B },
    );
    await refreshProviderDiscovery({
      discover: router.discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: both,
      now: 1,
    });
    await refreshProviderDiscovery({
      discover: router.discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: accounts({ profileId: `${PER_KEY}:default`, apiKey: KEY_A }),
      now: 2,
    });
    expect(getDiscoveredModels(PER_KEY).map((m) => m.id)).toEqual(["claude-opus-5-5"]);
    expect(accountListsModel(`${PER_KEY}:team`, "gpt-6-luna")).toBeUndefined();
  });

  it("with no account to ask (only plan accounts), nothing is listed and the catalogue's rows stand", async () => {
    const router = perKeyRouter({});
    await refreshProviderDiscovery({
      discover: router.discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: accounts(),
      now: 1,
    });
    expect(router.calls).toEqual([]);
    expect(getDiscoveredModels(PER_KEY)).toEqual([]);
  });

  it("never runs a router management sync", async () => {
    const readManagement = vi.fn(async (): Promise<RouterManagementView | undefined> => undefined);
    await refreshProviderDiscovery({
      discover: perKeyRouter({ [KEY_A]: ["claude-opus-5-5"] }).discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: accounts({ profileId: `${PER_KEY}:default`, apiKey: KEY_A }),
      readManagement,
      now: 1,
    });
    expect(readManagement).not.toHaveBeenCalled();
  });
});

describe("a per-key pass reports a catalogue change only when the union changed", () => {
  it("emits for the first landing, not for the same lists again, and again when one key's list changes", async () => {
    const events: string[] = [];
    setCatalogChangedSink((reason) => events.push(reason));
    try {
      const keys = accounts(
        { profileId: `${PER_KEY}:default`, apiKey: KEY_A },
        { profileId: `${PER_KEY}:team`, apiKey: KEY_B },
      );
      const same = perKeyRouter({ [KEY_A]: ["claude-opus-5-5"], [KEY_B]: ["gpt-6.2-sol"] });
      for (const now of [1_000, 400_000, 800_000]) {
        await refreshProviderDiscovery({
          discover: same.discover,
          providers: [rec({ id: PER_KEY })],
          resolveAccountKeys: keys,
          now,
        });
      }
      expect(events).toEqual(["discovery"]);

      const grown = perKeyRouter({ [KEY_A]: ["claude-opus-5-5"], [KEY_B]: ["gpt-6.2-sol", "claude-sonnet-5-5"] });
      await refreshProviderDiscovery({
        discover: grown.discover,
        providers: [rec({ id: PER_KEY })],
        resolveAccountKeys: keys,
        now: 1_200_000,
      });
      expect(events).toEqual(["discovery", "discovery"]);
    } finally {
      setCatalogChangedSink(null);
    }
  });
});

describe("kept across restarts", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-model-lists-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a restart offers each account's last good list, not the catalogue's rows", async () => {
    const file = path.join(dir, "router-model-lists.json");
    resetAccountModelListsForTests(file);
    await refreshProviderDiscovery({
      discover: perKeyRouter({ [KEY_A]: ["claude-opus-5-5", "gpt-6.2-sol"] }).discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: accounts({ profileId: `${PER_KEY}:default`, apiKey: KEY_A }),
      now: 1,
    });
    const written = JSON.parse(fs.readFileSync(file, "utf8")) as { providers: Record<string, Record<string, unknown>> };
    expect(Object.keys(written.providers[PER_KEY] ?? {})).toEqual([`${PER_KEY}:default`]);
    expect(JSON.stringify(written)).not.toContain(KEY_A);

    // The restart: memory gone, the file kept.
    resetDiscoveryCacheForTests();
    resetAccountModelListsForTests(file);
    expect(getDiscoveredModels(PER_KEY).map((m) => m.id)).toEqual(["claude-opus-5-5", "gpt-6.2-sol"]);
    expect(accountListsModel(`${PER_KEY}:default`, "grok-4.7")).toBe(false);
  });

  it("a failed fetch after a restart keeps the last good list", async () => {
    const file = path.join(dir, "router-model-lists.json");
    resetAccountModelListsForTests(file);
    const keys = accounts({ profileId: `${PER_KEY}:default`, apiKey: KEY_A });
    await refreshProviderDiscovery({
      discover: perKeyRouter({ [KEY_A]: ["claude-opus-5-5"] }).discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: keys,
      now: 1,
    });
    resetDiscoveryCacheForTests();
    resetAccountModelListsForTests(file);
    await refreshProviderDiscovery({
      discover: perKeyRouter({}, [KEY_A]).discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: keys,
      now: 2,
    });
    expect(getDiscoveredModels(PER_KEY).map((m) => m.id)).toEqual(["claude-opus-5-5"]);
  });
});

describe("a pass that can't read the accounts or their keys", () => {
  let dir: string;
  const file = () => path.join(dir, "router-model-lists.json");

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-model-lists-"));
    resetAccountModelListsForTests(file());
    await refreshProviderDiscovery({
      discover: perKeyRouter({ [KEY_A]: WITHOUT_GROK }).discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: accounts({ profileId: `${PER_KEY}:default`, apiKey: KEY_A }),
      now: 1,
    });
    // A restart: memory gone, the file kept.
    resetDiscoveryCacheForTests();
    resetAccountModelListsForTests(file());
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const noGrok = () => {
    const ids = getDiscoveredModels(PER_KEY).map((m) => m.id);
    expect(ids).toHaveLength(WITHOUT_GROK.length);
    expect(ids.some((id) => id.startsWith("grok-"))).toBe(false);
  };

  it("keeps every list when the store can't be read (no catalogue rows, so no Grok, now or after a restart)", async () => {
    const router = perKeyRouter({ [KEY_A]: ["claude-opus-5-5"] });
    await refreshProviderDiscovery({
      discover: router.discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: () => undefined,
      now: 2,
    });
    expect(router.calls).toEqual([]);
    noGrok();
    resetDiscoveryCacheForTests();
    resetAccountModelListsForTests(file());
    noGrok();
  });

  it("keeps the list when the account resolver throws", async () => {
    await refreshProviderDiscovery({
      discover: perKeyRouter({}).discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: () => {
        throw new Error("vault not ready");
      },
      now: 2,
    });
    noGrok();
  });

  it("keeps an account's list, and doesn't ask, when only its key didn't resolve", async () => {
    const router = perKeyRouter({});
    await refreshProviderDiscovery({
      discover: router.discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: accounts({ profileId: `${PER_KEY}:default` }),
      now: 2,
    });
    expect(router.calls).toEqual([]);
    noGrok();
    expect(accountListsModel(`${PER_KEY}:default`, "claude-opus-5-5")).toBe(true);
  });
});

describe("keys whose plans list nothing", () => {
  it("offer nothing, not the catalogue's rows", async () => {
    await refreshProviderDiscovery({
      discover: perKeyRouter({ [KEY_A]: [] }).discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: accounts({ profileId: `${PER_KEY}:default`, apiKey: KEY_A }),
      now: 1,
    });
    expect(getDiscoveredModels(PER_KEY)).toEqual([]);
    expect(hasDiscoveredModelList(PER_KEY)).toBe(true);
    expect(accountListsModel(`${PER_KEY}:default`, "claude-opus-5-5")).toBe(false);
  });
});

describe("a CLIProxyAPI router's discovery is as before", () => {
  it("one shared key, read at the root's /v1, then its management sync", async () => {
    const calls: Array<{ baseUrl: string; apiKey?: string }> = [];
    const discover: DiscoverFns = {
      ollama: vi.fn(async () => []),
      openaiCompat: vi.fn(async (params) => {
        calls.push({ baseUrl: params.baseUrl, apiKey: params.apiKey }); // secret-scan-ok: a typed runtime value, not a literal
        return [model("claude-opus-5-5")];
      }) as DiscoverFns["openaiCompat"],
    };
    const readManagement = vi.fn(async (): Promise<RouterManagementView | undefined> => undefined);
    const resolveAccountKeys = vi.fn(() => ({}));
    // A row added at runtime (an operator connect), with a wire path on its stored address.
    await refreshProviderDiscovery({
      discover,
      providers: [rec({ id: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1/chat/completions", discovery: true })],
      resolveApiKeys: () => ({ cliproxy: { apiKey: KEY_A, profileId: "cliproxy:default" } }),
      resolveAccountKeys,
      readManagement,
      now: 1,
    });
    expect(calls).toEqual([{ baseUrl: "http://127.0.0.1:8317/v1", apiKey: KEY_A }]);
    expect(resolveAccountKeys).not.toHaveBeenCalled();
    expect(readManagement).toHaveBeenCalled();
    expect(getDiscoveredModels("cliproxy").map((m) => m.id)).toEqual(["claude-opus-5-5"]);
  });

  it("a named second router counts through its stored type", async () => {
    const calls: string[] = [];
    const discover: DiscoverFns = {
      ollama: vi.fn(async () => []),
      openaiCompat: vi.fn(async (params) => {
        calls.push(params.baseUrl);
        return [model("gpt-6-luna")];
      }) as DiscoverFns["openaiCompat"],
    };
    await refreshProviderDiscovery({
      discover,
      providers: [
        rec({ id: "office-router", type: "cliproxy", baseUrl: "https://router.example/cpa/v1", discovery: true }),
      ],
      resolveApiKeys: () => ({}),
      readManagement: async () => undefined,
      now: 1,
    });
    expect(calls).toEqual(["https://router.example/cpa/v1"]);
  });
});

describe("what the manifest says each router is", () => {
  it("a named second router stands for its stored type; a claimed provider with a forged router type never does", async () => {
    const { providerReadsRouterManagement, providerDeclaresRouterDiscovery, providerListsModelsPerKey } =
      await import("./router-discovery.js");
    expect(providerReadsRouterManagement({ id: "router-b", type: "cliproxy" })).toBe(true);
    expect(providerDeclaresRouterDiscovery({ id: "router-b", type: "cliproxy" })).toBe(true);
    expect(providerListsModelsPerKey({ id: "router-b", type: "cliproxy" })).toBe(false);
    // The hosted router's autostart and untick pick rows by the cliproxy type: Player One Provider never is one.
    expect(providerReadsRouterManagement({ id: PER_KEY, type: "cliproxy" })).toBe(false);
    expect(providerReadsRouterManagement({ id: PER_KEY, type: PER_KEY })).toBe(false);
    expect(providerListsModelsPerKey({ id: PER_KEY, type: PER_KEY })).toBe(true);
    expect(providerListsModelsPerKey({ id: "cliproxy", type: "cliproxy" })).toBe(false);
  });
});

// T-1207 two extensions, step 3: a paid plan's account is Player One Provider's own and lists its models with its own
// key like any account; a trial plan's account (Player One Trial's) is never asked, as its one model is the plan's.
describe("plan accounts and per-key discovery", () => {
  const planCredential = (provider: string, planId: string) => ({
    type: "api_key" as const,
    provider,
    keyRef: { source: "vault" as const, provider: "player-one", id: `item-${planId}` },
    metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: planId },
  });
  const store = {
    version: 1,
    profiles: {
      [`${PER_KEY}:default`]: { type: "api_key" as const, provider: PER_KEY, key: KEY_A }, // secret-scan-ok: fixture
      [`${PER_KEY}:plan-pro`]: planCredential(PER_KEY, "pro"),
      "player-one-trial:plan-trial": planCredential("player-one-trial", "trial"),
    },
  } as never;

  const marker = (plans: Array<{ id: string; tier?: string }>) => {
    storeMocks.records = [rec({ id: PER_KEY, meta: { planCheck: { at: 1, outcome: "ok", trigger: "claim", plans } } })];
  };

  it("asks a paid plan's account beside the operator's key, and never the trial's", () => {
    marker([
      { id: "pro", tier: "paid" },
      { id: "trial", tier: "free-trial" },
    ]);
    expect(accountsOfProvider(store, PER_KEY)).toEqual([`${PER_KEY}:default`, `${PER_KEY}:plan-pro`]);
    expect(accountsOfProvider(store, "player-one-trial")).toEqual([]);
  });

  it("never asks a trial plan's account still under Player One Provider (not yet moved), nor a plan with no tier", () => {
    const legacy = {
      version: 1,
      profiles: {
        [`${PER_KEY}:default`]: { type: "api_key" as const, provider: PER_KEY, key: KEY_A }, // secret-scan-ok: fixture
        [`${PER_KEY}:plan-free-trial`]: planCredential(PER_KEY, "free-trial"),
        [`${PER_KEY}:plan-bare`]: planCredential(PER_KEY, "bare"),
        [`${PER_KEY}:plan-pro`]: planCredential(PER_KEY, "pro"),
      },
    } as never;
    marker([{ id: "free-trial", tier: "free-trial" }, { id: "bare" }, { id: "pro", tier: "paid" }]);
    expect(accountsOfProvider(legacy, PER_KEY)).toEqual([`${PER_KEY}:default`, `${PER_KEY}:plan-pro`]);
    // With no marker at all, no plan account is asked.
    storeMocks.records = [];
    expect(accountsOfProvider(legacy, PER_KEY)).toEqual([`${PER_KEY}:default`]);
  });

  it("lists a paid plan's models with its own key, and keeps them when that key later doesn't resolve", async () => {
    const router = perKeyRouter({ [KEY_B]: ["claude-opus-5-5"] });
    await refreshProviderDiscovery({
      discover: router.discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: accounts({ profileId: `${PER_KEY}:plan-pro`, apiKey: KEY_B }),
      now: 1,
    });
    expect(accountListsModel(`${PER_KEY}:plan-pro`, "claude-opus-5-5")).toBe(true);
    await refreshProviderDiscovery({
      discover: router.discover,
      providers: [rec({ id: PER_KEY })],
      resolveAccountKeys: accounts({ profileId: `${PER_KEY}:plan-pro` }),
      now: 2,
    });
    expect(router.calls).toHaveLength(1);
    expect(accountListsModel(`${PER_KEY}:plan-pro`, "claude-opus-5-5")).toBe(true);
  });

  it("discovers models on PLAYER_ONE_EXTRA_PROXY_HOSTS with redirect:error and refuses unapproved fixed-origin hosts without sending the key", async () => {
    const prevExtraHosts = process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS;
    process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS = "proxy.example.com";
    try {
      const router = perKeyRouter({ [KEY_A]: ["claude-opus-5-5"] });
      await refreshProviderDiscovery({
        discover: router.discover,
        providers: [rec({ id: PER_KEY, baseUrl: "https://proxy.example.com" })],
        resolveAccountKeys: accounts({ profileId: `${PER_KEY}:plan-pro`, apiKey: KEY_A }),
        now: 1,
      });
      expect(router.calls).toEqual([{ baseUrl: "https://proxy.example.com/v1", apiKey: KEY_A }]);
      expect(router.redirects).toEqual(["error"]);

      const hostileRouter = perKeyRouter({ [KEY_B]: ["claude-opus-5-5"] });
      await refreshProviderDiscovery({
        discover: hostileRouter.discover,
        providers: [rec({ id: PER_KEY, baseUrl: "https://proxy.example.com.evil.com" })],
        resolveAccountKeys: accounts({ profileId: `${PER_KEY}:plan-pro`, apiKey: KEY_B }),
        now: 2,
      });
      expect(hostileRouter.calls).toEqual([]);
    } finally {
      if (prevExtraHosts === undefined) {
        delete process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS;
      } else {
        process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS = prevExtraHosts;
      }
    }
  });
});
