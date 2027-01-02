import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../agents/model-catalog.runtime.js", () => ({
  loadModelCatalog: vi.fn(async () => [
    { id: "claude-opus-5-6", name: "Claude Opus 5.5", provider: "anthropic" },
    { id: "kimi-for-coding", name: "Kimi for Coding", provider: "kimi" },
  ]),
}));
vi.mock("../gateway/system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/system-entry.js")>()),
  appendModelFitRefusalSystemEntry: vi.fn(async () => ({ ok: true })),
}));

import { credentialExtensionState } from "../agents/auth-profiles/extension-ready.js";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
} from "../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { loadModelCatalog } from "../agents/model-catalog.runtime.js";
import { recordAccountModelList, resetAccountModelListsForTests } from "../agents/providers/router-account-lists.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../agents/providers/store.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { flushRouterCaches, nearestOfferedModel, primeRouterCatalog } from "../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import type { AccountChat } from "../auto-reply/account-visibility.js";
import { handleDirectiveOnly } from "../auto-reply/reply/directive-handling.impl.js";
import { parseInlineDirectives } from "../auto-reply/reply/directive-handling.js";
import { createModelSelectionState } from "../auto-reply/reply/model-selection.js";
import { clearModelAccountRefusals, noteModelRefusedByAccount } from "../canon/model-account-refusal.js";
import { setProviderExtensionInstalledStateResolver } from "../canon/provider-extension-installed.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { applySessionsPatchToStore } from "../gateway/sessions-patch.js";
import { appendModelFitRefusalSystemEntry } from "../gateway/system-entry.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createProject } from "../projects/store.js";

const KEY = "agent:main:aa:pool-refusal";
const KIMI = "kimi/kimi-for-coding";
const CFG = {} as PlayerOneConfig;
const CATALOG = async () => [
  { provider: "anthropic", id: "claude-opus-5-6", name: "Claude Opus 5.5" },
  { provider: "kimi", id: "kimi-for-coding", name: "Kimi for Coding" },
];

let dir = "";
let envBefore: Array<[string, string | undefined]> = [];

function saveAccounts(extra: Partial<AuthProfileStore> = {}): void {
  const allowed = { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" } as const;
  saveAuthProfileStore(
    {
      version: 1,
      profiles: {
        "anthropic:work": { type: "api_key", provider: "anthropic", key: "k-a" }, // secret-scan-ok: inert fixture
        "kimi:code": { type: "api_key", provider: "kimi", key: "k-k" }, // secret-scan-ok: inert fixture
      },
      accountPlace: { "anthropic:work": "routable", "kimi:code": "routable" },
      arcUse: { "anthropic:work": allowed, "kimi:code": allowed },
      ...extra,
    } as AuthProfileStore,
    dir,
  );
}

function pool(id: string, name: string, accountOrder: string[]): void {
  writeAccountPool({ id, name, isDefault: id === "default", accountOrder, strategy: { kind: "inherit" } });
}

/** A chat on Claude, the model it must keep. */
function chat(extra: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "s-1",
    updatedAt: 1,
    providerOverride: "anthropic",
    modelOverride: "claude-opus-5-6",
    ...extra,
  };
}

function patch(entry: SessionEntry, fields: Record<string, unknown>) {
  return applySessionsPatchToStore({
    cfg: CFG,
    store: { [KEY]: entry },
    storeKey: KEY,
    patch: { key: KEY, ...fields },
    loadGatewayModelCatalog: CATALOG,
  });
}

function slashModel(
  entry: SessionEntry,
  {
    model = KIMI,
    cfg = CFG,
    ...options
  }: {
    model?: string;
    cfg?: PlayerOneConfig;
    surface?: string;
    senderIsOwner?: boolean;
    accountChat?: AccountChat;
  } = {},
) {
  return handleDirectiveOnly({
    cfg,
    directives: parseInlineDirectives(`/model ${model}`),
    sessionEntry: entry,
    sessionStore: { [KEY]: entry },
    sessionKey: KEY,
    elevatedEnabled: false,
    elevatedAllowed: false,
    defaultProvider: "anthropic",
    defaultModel: "claude-opus-5-6",
    aliasIndex: { byAlias: new Map(), byKey: new Map() },
    allowedModelKeys: new Set(),
    allowedModelCatalog: [],
    resetModelOverride: false,
    provider: "anthropic",
    model: "claude-opus-5-6",
    initialModelLabel: "anthropic/claude-opus-5-6",
    formatModelSwitchEvent: (label) => `Switched to ${label}`,
    ...options,
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-pool-refusal-"));
  envBefore = ["PLAYER_ONE_AGENT_DIR", "PLAYER_ONE_AUTH_SINGLE_STORE"].map((name) => [name, process.env[name]]);
  process.env.PLAYER_ONE_AGENT_DIR = dir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  recheckAuthSingleStoreEnabled();
  clearRuntimeAuthProfileStoreSnapshots();
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
  saveAccounts();
  pool("default", "Default Pool", ["anthropic:work"]);
  pool("kimi-pool", "Kimi Pool", ["kimi:code"]);
  writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-6"] } });
  flushRouterCaches();
  vi.mocked(appendModelFitRefusalSystemEntry).mockClear();
});

afterEach(() => {
  setProviderExtensionInstalledStateResolver(undefined);
  clearModelAccountRefusals();
  resetAccountModelListsForTests();
  closeRoutingStore();
  closeProvidersStore();
  closePlayerOneDb();
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  clearRuntimeAuthProfileStoreSnapshots();
  for (const [name, value] of envBefore) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  recheckAuthSingleStoreEnabled();
  flushRouterCaches();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a model the chat's account pool can't run", () => {
  it.each([
    ["the operator's picker", {}],
    ["an agent's own switch", { initiatedBy: "agent" }],
  ])("is refused from %s, with the reason and what to do, and the chat keeps its model", async (_who, by) => {
    const result = await patch(chat(), { model: KIMI, ...by });

    expect(result.ok && result.modelRefused).toMatchObject({ kind: "MODEL_NOT_IN_POOL", candidate: KIMI });
    const message = (result as { modelRefused?: { message?: string } }).modelRefused?.message ?? "";
    expect(message).toContain("No account for kimi-for-coding is in Default Pool");
    expect(message).toContain("Pick another model or another account pool for this chat");
    expect(result.ok && result.entry).toMatchObject({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-6",
    });
  });

  it("is refused from /model, and never announced as set", async () => {
    const entry = chat();
    const reply = await slashModel(entry, { accountChat: { forOwner: true, sessionKey: KEY } });

    expect(reply?.text).toContain("No account for kimi-for-coding is in Default Pool");
    expect(reply?.text).toContain("The chat stays on its current model.");
    expect(reply?.text).not.toContain("Model set to");
    expect(entry).toMatchObject({ providerOverride: "anthropic", modelOverride: "claude-opus-5-6" });
    expect(appendModelFitRefusalSystemEntry).toHaveBeenCalledWith(
      expect.objectContaining({ refusal: expect.objectContaining({ kind: "MODEL_NOT_IN_POOL", candidate: KIMI }) }),
    );
  });

  it("names no pool in a group", async () => {
    const reply = await slashModel(chat(), { accountChat: { forOwner: true, sessionKey: KEY, isGroup: true } });

    expect(reply?.text).toContain("this chat's accounts can't run it");
    expect(reply?.text).not.toContain("Default Pool");
    expect(appendModelFitRefusalSystemEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        refusal: expect.objectContaining({
          kind: "MODEL_NOT_IN_POOL",
          candidate: KIMI,
          message: expect.stringContaining("this chat's accounts can't run it"),
          operatorMessage: expect.stringContaining("Default Pool"),
        }),
      }),
    );
    const persistedRefusal = vi.mocked(appendModelFitRefusalSystemEntry).mock.calls.at(-1)?.[0]?.refusal;
    expect(persistedRefusal && "message" in persistedRefusal ? persistedRefusal.message : "").not.toContain(
      "Default Pool",
    );
  });

  it("names no pool or account to a sandboxed chat's agent, and keeps the operator's sentence apart", async () => {
    const result = await applySessionsPatchToStore({
      cfg: { agents: { defaults: { sandbox: { mode: "all" } } } } as PlayerOneConfig,
      store: { [KEY]: chat() },
      storeKey: KEY,
      patch: { key: KEY, model: KIMI },
      loadGatewayModelCatalog: CATALOG,
    });

    const refused = result.ok ? result.modelRefused : undefined;
    expect(refused).toMatchObject({
      kind: "MODEL_NOT_IN_POOL",
      operatorMessage: expect.stringContaining("Default Pool"),
    });
    expect((refused as { message?: string }).message).toContain("this chat's accounts can't run it");
    expect((refused as { message?: string }).message).not.toContain("Default Pool");
  });

  it("is the model the turn itself would pass over", async () => {
    const entry = chat({ providerOverride: "kimi", modelOverride: "kimi-for-coding" });
    const state = await createModelSelectionState({
      cfg: CFG,
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: entry,
      sessionStore: { [KEY]: entry },
      sessionKey: KEY,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-5-6",
      provider: "anthropic",
      model: "claude-opus-5-6",
      hasModelDirective: false,
    });

    expect(state.provider).toBe("anthropic");
  });
});

describe("a model on an account that doesn't offer it, from /model", () => {
  const OTHER = "kimi:other";
  const withOther = (place: "routable" | "not_routable") => {
    saveAccounts({
      profiles: {
        "anthropic:work": { type: "api_key", provider: "anthropic", key: "k-a" }, // secret-scan-ok: inert fixture
        "kimi:code": { type: "api_key", provider: "kimi", key: "k-k" }, // secret-scan-ok: inert fixture
        [OTHER]: { type: "api_key", provider: "kimi", key: "k-o" }, // secret-scan-ok: inert fixture
      },
      accountPlace: { "anthropic:work": "routable", "kimi:code": "routable", [OTHER]: place },
    });
    pool("default", "Default Pool", ["anthropic:work", "kimi:code", OTHER]);
    flushRouterCaches();
  };
  const pick = (entry: SessionEntry) =>
    slashModel(entry, {
      model: `${KIMI}@kimi:code`,
      senderIsOwner: true,
      accountChat: { forOwner: true, sessionKey: KEY },
    });

  beforeEach(() => recordAccountModelList("kimi", "kimi:code", { models: [], fetchedAt: 1 }));

  it("is refused with the account's reason when the only other account is only when picked", async () => {
    withOther("not_routable");
    const entry = chat();
    const reply = await pick(entry);

    expect(reply?.text).toContain("doesn't offer this model. Pick another model");
    expect(reply?.text).not.toContain("Model set to");
    expect(entry).toMatchObject({ providerOverride: "anthropic", modelOverride: "claude-opus-5-6" });
  });

  it("is written when another account that is on for Chat may answer", async () => {
    withOther("routable");
    const entry = chat();
    await pick(entry);

    expect(entry).toMatchObject({ providerOverride: "kimi", modelOverride: "kimi-for-coding" });
  });
});

describe("a pick that is still written", () => {
  it("runs in the chat's own pool, by the picker and by /model", async () => {
    const own = { poolId: "kimi-pool", poolAssignedBy: "operator" } as const;
    const picked = await patch(chat(own), { model: KIMI });
    expect(picked.ok && picked.modelRefused).toBeUndefined();
    expect(picked.ok && picked.entry.modelOverride).toBe("kimi-for-coding");

    const entry = chat(own);
    expect((await slashModel(entry))?.text).toContain(`Model set to ${KIMI}`);
    expect(entry.modelOverride).toBe("kimi-for-coding");
  });

  it("is judged by a pool picked in the same change", async () => {
    const result = await patch(chat(), { model: KIMI, poolId: "kimi-pool" });

    expect(result.ok && result.modelRefused).toBeUndefined();
    expect(result.ok && result.entry).toMatchObject({ modelOverride: "kimi-for-coding", poolId: "kimi-pool" });
  });

  it("is judged by the project a new chat is about to be filed in", async () => {
    const project = createProject({ name: "Kimi Project", allowedPools: ["kimi-pool"] });
    const create = (projectId?: string) =>
      applySessionsPatchToStore({
        cfg: CFG,
        store: {},
        storeKey: KEY,
        patch: { key: KEY, model: KIMI },
        ...(projectId ? { projectId } : {}),
        loadGatewayModelCatalog: CATALOG,
      });

    const filed = await create(project.id);
    expect(filed.ok && filed.modelRefused).toBeUndefined();
    expect(filed.ok && filed.entry.modelOverride).toBe("kimi-for-coding");
    const unfiled = await create();
    expect(unfiled.ok && unfiled.modelRefused).toMatchObject({ kind: "MODEL_NOT_IN_POOL" });
  });

  it("only waits for an account that is cooling down", async () => {
    pool("default", "Default Pool", ["anthropic:work", "kimi:code"]);
    saveAccounts({
      usageStats: { "kimi:code": { usageCooldownUntil: Date.now() + 3_600_000, usageCooldownReason: "rate_limit" } },
    } as Partial<AuthProfileStore>);

    const result = await patch(chat(), { model: KIMI });

    expect(result.ok && result.modelRefused).toBeUndefined();
    expect(result.ok && result.entry.modelOverride).toBe("kimi-for-coding");
  });
});

describe("a local model that needs no key and has no stored account", () => {
  const LOCAL = "local-llm/small-model";
  const LOCAL_CFG = {
    models: {
      providers: {
        "local-llm": {
          baseUrl: "http://127.0.0.1:8080/v1",
          api: "openai-completions",
          models: [
            {
              id: "small-model",
              name: "Small Model",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32_768,
              maxTokens: 4096,
            },
          ],
        },
      },
    },
  } as PlayerOneConfig;
  const catalog = async () => [...(await CATALOG()), { provider: "local-llm", id: "small-model", name: "Small Model" }];
  const pick = (entry: SessionEntry, model = LOCAL) =>
    applySessionsPatchToStore({
      cfg: LOCAL_CFG,
      store: { [KEY]: entry },
      storeKey: KEY,
      patch: { key: KEY, model },
      loadGatewayModelCatalog: catalog,
    });
  /** The model a reply runs on, in a chat that has the local model picked. */
  const replyModel = async (extra: Partial<SessionEntry> = {}) => {
    const entry = chat({ providerOverride: "local-llm", modelOverride: "small-model", ...extra });
    const state = await createModelSelectionState({
      cfg: LOCAL_CFG,
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: entry,
      sessionStore: { [KEY]: entry },
      sessionKey: KEY,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-5-6",
      provider: "anthropic",
      model: "claude-opus-5-6",
      hasModelDirective: false,
    });
    return { ran: `${state.provider}/${state.model}`, told: entry.temporaryFallback?.reason };
  };

  it("is accepted in Default Pool, by the picker and by /model, and is the model that replies", async () => {
    pool("default", "Default Pool", ["anthropic:work", "local-llm:config"]);

    const picked = await pick(chat());
    expect(picked.ok && picked.modelRefused).toBeUndefined();
    expect(picked.ok && picked.entry).toMatchObject({ providerOverride: "local-llm", modelOverride: "small-model" });

    const entry = chat();
    expect((await slashModel(entry, { model: LOCAL, cfg: LOCAL_CFG, surface: "webchat" }))?.text).toContain(
      `Model set to ${LOCAL}`,
    );
    expect(entry.modelOverride).toBe("small-model");

    expect(await replyModel()).toEqual({ ran: LOCAL, told: undefined });
  });

  it.each([
    [
      "in Default Pool, when only another pool lists it",
      () => pool("kimi-pool", "Kimi Pool", ["kimi:code", "local-llm:config"]),
      {},
    ],
    [
      "in a named pool, even one that lists it",
      () => pool("kimi-pool", "Kimi Pool", ["kimi:code", "local-llm:config"]),
      { poolId: "kimi-pool", poolAssignedBy: "operator" as const },
    ],
    [
      "in Default Pool, when its provider has an account outside the pool",
      () => {
        pool("default", "Default Pool", ["anthropic:work", "local-llm:config"]);
        const key = (provider: string) => ({ type: "api_key" as const, provider, key: `k-${provider}` }); // secret-scan-ok: inert fixture
        saveAccounts({ profiles: { "anthropic:work": key("anthropic"), "local-llm:key": key("local-llm") } });
      },
      {},
    ],
  ])("is refused %s, and a chat already on it runs its default model", async (_label, arrange, row) => {
    arrange();

    const result = await pick(chat(row));
    expect(result.ok && result.modelRefused).toMatchObject({ kind: "MODEL_NOT_IN_POOL", candidate: LOCAL });
    expect(result.ok && result.entry.modelOverride).toBe("claude-opus-5-6");
    expect((await replyModel(row)).ran).toBe("anthropic/claude-opus-5-6");
  });
});

describe.each(["not_installed", "unknown"] as const)("a picked account whose extension is %s", (state) => {
  const PLAN = "anthropic:plan";
  const PICK = `anthropic/claude-opus-5-6@${PLAN}`;
  const onKimi = () => chat({ providerOverride: "kimi", modelOverride: "kimi-for-coding" });

  beforeEach(() => {
    const allowed = { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" } as const;
    saveAccounts({
      profiles: {
        [PLAN]: {
          type: "oauth",
          provider: "anthropic",
          access: "a-plan", // secret-scan-ok: inert fixture
          refresh: "r-plan", // secret-scan-ok: inert fixture
          expires: Date.now() + 3_600_000,
        },
        "kimi:code": { type: "api_key", provider: "kimi", key: "k-k" }, // secret-scan-ok: inert fixture
      },
      accountPlace: { [PLAN]: "routable", "kimi:code": "routable" },
      arcUse: { [PLAN]: allowed, "kimi:code": allowed },
    } as Partial<AuthProfileStore>);
    writeRoutingTable({ default: { models: [KIMI] } });
    // Only Anthropic's subscription sign-in: missing, or not known because the extension list can't be read.
    setProviderExtensionInstalledStateResolver((provider, type) =>
      provider === "anthropic" && type !== "api_key" ? state : "installed",
    );
    flushRouterCaches();
  });

  it.each([
    ["a pick in a running chat", () => ({ [KEY]: onKimi() })],
    ["a new chat", () => ({})],
  ])("stays the chat's in its pool, so the chat isn't handed to its route: %s", async (_n, rows) => {
    pool("default", "Default Pool", [PLAN, "kimi:code"]);

    const result = await applySessionsPatchToStore({
      cfg: CFG,
      store: rows(),
      storeKey: KEY,
      patch: { key: KEY, model: PICK },
      loadGatewayModelCatalog: CATALOG,
    });

    expect(result.ok && result.modelRefused).toBeUndefined();
    const entry = result.ok ? result.entry : undefined;
    expect(entry).toMatchObject({ providerOverride: "anthropic", authProfileOverride: PLAN });
    expect(credentialExtensionState(ensureAuthProfileStore().profiles[PLAN])).toBe(state);
  });

  it("is refused outside the pool", async () => {
    pool("default", "Default Pool", ["kimi:code"]);

    const result = await patch(onKimi(), { model: PICK });

    expect(result.ok && result.modelRefused).toMatchObject({ kind: "MODEL_NOT_IN_POOL" });
  });
});

describe("a model the provider's accounts don't offer, with a nearest one they do", () => {
  const HELPER = "agent:main:subagent:helper-1";
  const HELPER_CFG = { agents: { defaults: { subagents: { model: KIMI } } } } as PlayerOneConfig;
  const helperRow = (): SessionEntry => ({ sessionId: "s-2", updatedAt: 1, spawnedBy: KEY });

  beforeEach(async () => {
    const at = "2026-12-12T12:00:00Z";
    const flat = { default: { mode: "flat_rate", by: "operator", at }, models: {} };
    saveAccounts({ ownerBilling: { "anthropic:work": flat, "kimi:code": flat } } as Partial<AuthProfileStore>);
    pool("default", "Default Pool", ["anthropic:work", "kimi:code"]);
    const row = (provider: string, id: string, input: number) => ({
      id,
      name: id,
      provider,
      capabilities: { agentic: "native" },
      grades: { provider: { power: 8, speed: 4 } },
      cost: { input, output: input * 5, cacheRead: 0, cacheWrite: 0 },
      releasedAt: "2026-12-01",
    });
    vi.mocked(loadModelCatalog).mockResolvedValueOnce([
      row("anthropic", "claude-opus-5-6", 4),
      row("kimi", "kimi-for-coding", 2),
      row("kimi", "kimi-near", 1),
    ] as never);
    await primeRouterCatalog();
    noteModelRefusedByAccount({ provider: "kimi", modelId: "kimi-for-coding", profileId: "kimi:code" });
    // What the turn moves to: without it every case below would be the route's.
    expect(
      nearestOfferedModel({
        cfg: CFG,
        store: ensureAuthProfileStore(),
        poolId: "default",
        provider: "kimi",
        model: "kimi-for-coding",
      }),
    ).toEqual({ provider: "kimi", model: "kimi-near" });
  });

  const start = (storeKey: string, rows: Record<string, SessionEntry>, extra: Record<string, unknown> = {}) =>
    applySessionsPatchToStore({
      cfg: CFG,
      store: rows,
      storeKey,
      patch: { key: storeKey, model: KIMI },
      loadGatewayModelCatalog: CATALOG,
      ...extra,
    });

  it.each([
    ["a chat this write makes", () => start(KEY, {})],
    [
      "a chat whose row its first message has just made",
      () => start(KEY, { [KEY]: { sessionId: "s-1", updatedAt: 1 } }, { newChat: true }),
    ],
    ["a helper's configured default", () => start(HELPER, { [HELPER]: helperRow() }, { cfg: HELPER_CFG })],
  ])("stays at the start, so the same provider pays: %s", async (_name, run) => {
    const result = await run();

    expect(result.ok && result.modelRefused).toBeUndefined();
    expect(result.ok && result.entry).toMatchObject({ providerOverride: "kimi", modelOverride: "kimi-for-coding" });
  });

  it.each([
    ["the picker", () => patch(chat(), { model: KIMI })],
    ["an agent's own switch", () => patch(chat(), { model: KIMI, initiatedBy: "agent" })],
    [
      "the model an agent names for a helper",
      () =>
        start(
          HELPER,
          { [HELPER]: helperRow() },
          { cfg: HELPER_CFG, patch: { key: HELPER, model: KIMI, initiatedBy: "agent" } },
        ),
    ],
  ])("is refused as a pick: %s", async (_name, run) => {
    const result = await run();

    expect(result.ok && result.modelRefused).toMatchObject({ kind: "MODEL_NOT_IN_POOL", candidate: KIMI });
  });

  it("is refused from /model", async () => {
    const entry = chat();

    expect((await slashModel(entry))?.text).toContain("Can't switch to");
    expect(entry.modelOverride).toBe("claude-opus-5-6");
  });
});
