/**
 * The offer to move a saved default to a newer model: when it is raised, what each answer does, and who may give one.
 * The stores, the catalogue, the config file and the Inbox's own methods are the real ones. The chats and the levels
 * they run at after a switch are in `auto-reply/reply/default-model-move.turn.test.ts`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recommendMovedModel } from "../../test/helpers/default-model-move.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  replaceRuntimeAuthProfileStoreSnapshots,
  saveAuthProfileStore,
} from "../agents/auth-profiles/store.js";
import type { AuthProfileCredential, AuthProfileStore } from "../agents/auth-profiles/types.js";
import { setProvidersDbPathForTests } from "../agents/providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../agents/providers/virtual-account-adapter.js";
import { type PoolHarnessId, writeAccountPool } from "../agents/routing/pools-store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import {
  readRoutingTable,
  setModelNotRoutable,
  setRoutingDbPathForTests,
  setSessionRoute,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../agents/routing/store.js";
import { migrateSupersededRoutingChains } from "../agents/routing/superseded.js";
import {
  clearModelAccountRefusals,
  noteModelRefusedByAccount,
  noteModelServedByAccount,
} from "../canon/model-account-refusal.js";
import { bundledCatalogue, replaceCatalogue } from "../catalog/catalogue-holder.js";
import {
  askOperator,
  cancelOperatorRequest,
  closeOperatorRequest,
  getOperatorRequest,
  listOperatorRequests,
  type OperatorRequest,
  respondToOperatorRequest,
} from "../channels/operator/registry.js";
import { clearConfigCache, clearRuntimeConfigSnapshot, loadConfig } from "../config/config.js";
import type { ModelRoutingConfig } from "../config/types.model-routing.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import {
  DEFAULT_MODEL_MOVE,
  DEFAULT_MODEL_MOVE_ENTRY,
  offerDefaultModelMove,
  registerDefaultModelMoveAnswer,
} from "./default-model-move.js";
import { GATEWAY_CLIENT_IDS } from "./protocol/client-info.js";
import { operatorHandlers } from "./server-methods/operator.js";
import type { GatewayClient } from "./server-methods/types.js";

/** A config write that fails before it lands, or after, with something else done while it ran. */
const configWrite = vi.hoisted(() => ({
  fails: undefined as "before" | "after" | undefined,
  failsNext: undefined as "before" | undefined,
  meanwhile: undefined as (() => void) | undefined,
}));
vi.mock("../config/mutate.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../config/mutate.js")>();
  const mutateConfigFile: typeof real.mutateConfigFile = async (mutator, opts) => {
    if (configWrite.fails === "before") {
      throw new Error("the config is locked");
    }
    const result = await real.mutateConfigFile(mutator, opts);
    configWrite.meanwhile?.();
    if (configWrite.fails === "after") {
      throw Object.assign(new Error("runtime snapshot refresh failed"), { persisted: true });
    }
    configWrite.fails = configWrite.failsNext;
    configWrite.failsNext = undefined;
    return result;
  };
  return { ...real, mutateConfigFile };
});

/** What the Vault answers for an item: its value, or nothing it can read; and something else done while it is read. */
const vault = vi.hoisted(() => ({
  items: {} as Record<string, string>,
  meanwhile: undefined as (() => void) | undefined,
}));
vi.mock("../secrets/resolve.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../secrets/resolve.js")>()),
  resolveSecretRefString: async (ref: { id: string }) => {
    vault.meanwhile?.();
    const value = vault.items[ref.id];
    if (value === undefined) {
      throw new Error("the Vault can't be read");
    }
    return value;
  },
}));

const { from, to } = DEFAULT_MODEL_MOVE;
const OLD = `anthropic/${from}`;
const NEW = `anthropic/${to}`;
const FALLBACK = "openai/gpt-6";
const SWITCH = "Switch to Opus 5.6";
const KEEP = "Keep Opus 5.5";
const WHERE = "in Admin, Routing & Models.";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "default-model-move-"));
const configFile = path.join(home, ".1p", "1p.json");
let installs = 0;
const OLD_AT_MAX = {
  agents: { list: [{ id: "main" }], defaults: { models: { [OLD]: { params: { thinking: "max" } } } } },
};

const SIGN_IN: AuthProfileCredential = {
  type: "oauth",
  provider: "anthropic",
  access: "sk-ant-oat01-test", // secret-scan-ok: inert fixture
  refresh: "sk-ant-ort01-test", // secret-scan-ok: inert fixture
  expires: Date.now() + 86_400_000,
};
const via = (ref: string) => ({
  via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: ref, ref, label: "CLIProxyAPI" },
});
const KEY: AuthProfileCredential = { type: "api_key", provider: "anthropic", key: "sk-ant-api03-test" }; // secret-scan-ok: inert fixture
/** A key kept in the Vault: what the accounts file holds is the reference. */
const inVault = (id: string) =>
  ({
    type: "api_key",
    provider: "anthropic",
    keyRef: { source: "vault", provider: "player-one", id },
  }) as AuthProfileCredential;
const routerAccount = (servedModels: string[]): AuthProfileCredential => ({
  type: "api_key",
  provider: "anthropic",
  key: "router-test-key", // secret-scan-ok: inert fixture
  accountKind: "subscription",
  servedModels,
  servedKinds: ["chat"],
  display: { plan: "max", status: "active" },
  ...via("a1"),
});

function client(id: string, mode: string, internal?: Record<string, unknown>): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.admin", "operator.write"],
      client: { id, mode, version: "1", platform: "test" },
    },
    ...(internal ? { internal } : {}),
  } as unknown as GatewayClient;
}
const OPERATOR = client(GATEWAY_CLIENT_IDS.CONTROL_UI, "webchat");
const NOT_THE_OPERATOR: Array<[string, GatewayClient]> = [
  ["an agent's own connection", client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, "backend")],
  ["the command line", client(GATEWAY_CLIENT_IDS.CLI, "cli")],
  [
    "an API key",
    client(GATEWAY_CLIENT_IDS.CONTROL_UI, "webchat", {
      apiKeyCaller: { keyId: "k", contactId: "c", displayName: "A tool" },
    }),
  ],
  [
    "a chat's local capability",
    client(GATEWAY_CLIENT_IDS.CONTROL_UI, "webchat", {
      localRuntimeCapability: { capabilityId: "cap", sessionKey: "agent:main:main" },
    }),
  ],
];

type Reply = { ok: boolean; error?: string; message?: string; request?: OperatorRequest };

async function call(method: string, params: Record<string, unknown>, as = OPERATOR): Promise<Reply> {
  let reply: Reply | undefined;
  await operatorHandlers[method]({
    params,
    client: as,
    respond: (ok: boolean, payload: unknown) => {
      reply = { ...(payload as Reply), ok };
    },
  } as unknown as Parameters<(typeof operatorHandlers)[string]>[0]);
  if (!reply) {
    throw new Error(`${method} answered nothing`);
  }
  return reply;
}

const respond = (entry: OperatorRequest, answer: string, as = OPERATOR) =>
  call("operator.respondToRequest", { requestId: entry.id, answer, revision: entry.revision }, as);

type Setup = {
  profiles?: Record<string, AuthProfileCredential>;
  table?: ModelRoutingConfig;
  config?: Record<string, unknown>;
  /** Accounts not used automatically, by their place. */
  place?: Record<string, string>;
};

/** A fresh install: its accounts in the Default pool, its saved default, its config. */
function install({
  profiles = { "anthropic:via:cliproxy:a1": routerAccount([from, to]) },
  table = { default: { models: [OLD, FALLBACK] } },
  config = {},
  place = {},
}: Setup = {}): void {
  installs += 1;
  const dir = path.join(home, `install-${installs}`);
  fs.mkdirSync(dir, { recursive: true });
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  setOrchestrationDbPathForTests(path.join(dir, "orchestration.db"));
  fs.writeFileSync(configFile, JSON.stringify({ agents: { list: [{ id: "main" }] }, ...config }));
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  const ids = Object.keys(profiles);
  const at = "2026-12-01T00:00:00Z";
  const each = <T>(value: T): Record<string, T> => Object.fromEntries(ids.map((id) => [id, value]));
  saveAuthProfileStore({
    version: 1,
    profiles,
    arcUse: each({ allowed: true, by: "operator", at }),
    accountPlace: { ...each("routable"), ...place },
    ownerBilling: each({ default: { mode: "flat_rate", by: "operator", at }, models: {} }),
  } as AuthProfileStore);
  pool("default", ids);
  writeRoutingTable(table);
  flushRouterCaches();
}

function pool(id: string, accountOrder: string[], profileId?: string, allowedHarnesses?: PoolHarnessId[]): void {
  writeAccountPool({
    id,
    name: id,
    isDefault: id === "default",
    strategy: profileId ? { kind: "profile", profileId } : { kind: "inherit" },
    accountOrder,
    ...(allowedHarnesses ? { allowedHarnesses } : {}),
  });
}

function offers(): OperatorRequest[] {
  return listOperatorRequests().filter(
    (request) => request.source.kind === "system" && request.source.id === DEFAULT_MODEL_MOVE_ENTRY,
  );
}

async function raised(): Promise<OperatorRequest> {
  expect(await offerDefaultModelMove()).toBe(true);
  const [entry] = offers();
  return entry;
}

const levelOf = (ref: string) => loadConfig().agents?.defaults?.models?.[ref]?.params?.thinking;

beforeEach(() => {
  // The global setup takes stubbed variables back after every case.
  vi.stubEnv("HOME", home);
  vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, ".1p"));
  fs.mkdirSync(path.join(home, ".1p"), { recursive: true });
  // An account's own model list can't be read here (`account-model-list.test.ts` has the ones that can).
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("no network in this test")));
  vault.items = {};
  vault.meanwhile = undefined;
  configWrite.fails = undefined;
  configWrite.failsNext = undefined;
  configWrite.meanwhile = undefined;
  recommendMovedModel();
  clearModelAccountRefusals();
  registerVirtualAccountAdapter({
    id: "cliproxy",
    connectionHealth: () => ({ healthy: true }),
  } as unknown as VirtualAccountAdapter);
  clearNotificationChannelsForTests();
  registerNotificationChannel(
    createWebUiNotificationChannel({ emitAlert: () => undefined, hasConnectedBrowser: () => false }),
  );
  registerDefaultModelMoveAnswer();
});

afterEach(() => {
  closeOrchestrationDb();
  clearVirtualAccountAdaptersForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  clearNotificationChannelsForTests();
  replaceCatalogue(bundledCatalogue());
});

afterAll(() => {
  setOrchestrationDbPathForTests(null);
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

describe("when the offer is raised", () => {
  const LISTED = { "anthropic:via:cliproxy:a1": routerAccount([from, to]) };
  const LACKS = { "anthropic:via:cliproxy:b1": { ...routerAccount([from]), ...via("b1") } as AuthProfileCredential };

  it("is one waiting entry from Arc, with two choices and no deadline", async () => {
    install();
    const entry = await raised();
    expect(entry).toMatchObject({
      status: "pending",
      question: "Switch your default model to Opus 5.6?",
      tagline: "Arc found it on your connection. Nothing changes unless you switch.",
      sender: { kind: "system", label: "Arc" },
      urgency: "low",
      options: [SWITCH, KEEP],
      optionEffects: {
        [SWITCH]: "Opus 5.6 takes Opus 5.5's place in your default order.",
        [KEEP]: `Nothing changes. You can switch later ${WHERE}`,
      },
    });
    expect(entry.deadline).toBeUndefined();
    expect(entry.recommendation).toBeUndefined();
    expect(entry.body).toEqual({
      markdown: [
        "Anthropic reports that Opus 5.6 does better than Opus 5.5 at coding tasks an agent works through by itself.",
        "Until you switch, new chats here start on Opus 5.5.",
        "If you switch, chats and scheduled tasks that follow the default use Opus 5.6 from their next message or run. This includes open chats that follow the default. If your connection refuses Opus 5.6, Arc answers with the next Claude model it offers.",
        "Opus 5.6 starts at Medium effort, where Opus 5.5 starts at High. A level you set yourself is kept.",
        "Chats, agents, rules and account pools with their own choice of model stay as they are.",
      ].join("\n\n"),
    });
  });

  it("is in the Default Project's Inbox and history, as well as under all projects", async () => {
    install();
    const entry = await raised();
    const ids = async (method: string, params: Record<string, unknown>) =>
      ((await call(method, params)) as unknown as { requests: OperatorRequest[] }).requests.map(
        (request) => request.id,
      );
    const inDefault = { projectId: DEFAULT_PROJECT_ID };
    expect(await ids("operator.inboxList", inDefault)).toEqual([entry.id]);
    expect(await ids("operator.inboxListAll", {})).toEqual([entry.id]);
    await respond(entry, KEEP);
    expect(await ids("operator.inboxList", inDefault)).toEqual([]);
    expect(await ids("operator.inboxList", { ...inDefault, view: "history" })).toEqual([entry.id]);
  });

  it("leaves out what the catalogue in hand doesn't say", async () => {
    recommendMovedModel({ effort: "high", description: "The latest Opus." });
    install();
    const body = JSON.stringify((await raised()).body);
    expect(body).not.toContain("Anthropic reports");
    expect(body).not.toContain("effort");
  });

  it("is raised once, whatever is done with it", async () => {
    install();
    const entry = await raised();
    expect(await offerDefaultModelMove()).toBe(true);
    expect((await respond(entry, KEEP)).ok).toBe(true);
    expect(await offerDefaultModelMove()).toBe(true);
    expect(offers()).toHaveLength(1);

    install();
    const dismissed = await raised();
    expect((await call("operator.dismissRequest", { requestId: dismissed.id, undoWindowMs: 0 })).ok).toBe(true);
    expect(await offerDefaultModelMove()).toBe(true);
    expect(offers().map((request) => request.status)).toEqual(["dismissed"]);
    expect(readRoutingTable().default).toEqual({ models: [OLD, FALLBACK] });
  });

  it("waits until a direct key has served the model, and goes back to waiting when it refuses it", async () => {
    install({ profiles: { "anthropic:key": KEY } });
    expect(await offerDefaultModelMove()).toBe(false);
    const ref = { provider: "anthropic", modelId: to, profileId: "anthropic:key" };
    noteModelServedByAccount(ref);
    noteModelRefusedByAccount(ref);
    expect(await offerDefaultModelMove()).toBe(false);
    clearModelAccountRefusals();
    noteModelServedByAccount(ref);
    expect(await offerDefaultModelMove()).toBe(true);
  });

  // The limit on direct Claude sign-ins (`heldByDirectSignIn`): delete it with the check.
  it("is not raised while the default may run on a direct Claude sign-in, even one that served the model", async () => {
    const SETUP_TOKEN = { type: "token", provider: "anthropic", token: "sk-ant-oat01-test" } as AuthProfileCredential; // secret-scan-ok: inert fixture
    const TOKEN_AS_KEY = { type: "api_key", provider: "anthropic", key: "sk-ant-oat01-test" } as AuthProfileCredential; // secret-scan-ok: inert fixture
    vault.items = { "token-item": "sk-ant-oat01-test" }; // secret-scan-ok: inert fixture
    const router = routerAccount([from, to]);
    // The last one's value can't be read, so it could be such a token.
    for (const account of [SIGN_IN, SETUP_TOKEN, TOKEN_AS_KEY, inVault("token-item"), inVault("unread-item")]) {
      const served = { provider: "anthropic", modelId: to, profileId: "anthropic:direct" };
      install({ profiles: { "anthropic:direct": account } });
      noteModelServedByAccount(served);
      expect(await offerDefaultModelMove()).toBe(false);

      // Beside a router's account, wherever it stands in the order: a chat can be placed on it or move to it.
      install({ profiles: { "anthropic:via:cliproxy:a1": router, "anthropic:direct": account } });
      expect(await offerDefaultModelMove()).toBe(false);
      expect(offers()).toEqual([]);

      // A default that names the router's account moves to the pool's others at a limit.
      const named = { default: { models: [`${OLD}@anthropic:via:cliproxy:a1`] } };
      install({ profiles: { "anthropic:via:cliproxy:a1": router, "anthropic:direct": account }, table: named });
      expect(await offerDefaultModelMove()).toBe(false);
      expect(offers()).toEqual([]);

      // Kept for hand picks: a person can keep a chat that follows the default on it.
      install({
        profiles: { "anthropic:via:cliproxy:a1": router, "anthropic:direct": account },
        place: { "anthropic:direct": "not_routable" },
      });
      expect(await offerDefaultModelMove()).toBe(false);
      expect(offers()).toEqual([]);

      // Another provider's sign-in, or one in a pool the default doesn't decide for, is no part of the default.
      install({
        profiles: {
          "anthropic:via:cliproxy:a1": router,
          "openai-codex:direct": { ...account, provider: "openai-codex" } as AuthProfileCredential,
        },
      });
      expect(await offerDefaultModelMove()).toBe(true);
      install({
        profiles: { "anthropic:via:cliproxy:a1": router, "anthropic:direct": account },
        table: { lists: { mine: { models: [OLD] } }, default: { models: [OLD] } },
      });
      pool("default", ["anthropic:via:cliproxy:a1"]);
      pool("own", ["anthropic:direct"], "mine");
      expect(await offerDefaultModelMove()).toBe(true);
    }
  });

  it("reads the limit from the accounts as they are stored, not from the copy the gateway holds", async () => {
    vault.items = { "key-item": "sk-ant-api03-test" }; // secret-scan-ok: inert fixture
    const router = routerAccount([from, to]);
    // No copy: the key is a reference alone, and a real one by its value.
    install({ profiles: { "anthropic:via:cliproxy:a1": router, "anthropic:direct": inVault("key-item") } });
    clearRuntimeAuthProfileStoreSnapshots();
    expect(await offerDefaultModelMove()).toBe(true);

    // A copy made while the Vault couldn't be read leaves the sign-in out.
    const token = {
      type: "token",
      provider: "anthropic",
      tokenRef: { source: "vault", provider: "player-one", id: "token-item" },
    } as AuthProfileCredential;
    install({ profiles: { "anthropic:via:cliproxy:a1": router, "anthropic:direct": token } });
    const copy = structuredClone(ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }));
    delete copy.profiles["anthropic:direct"];
    replaceRuntimeAuthProfileStoreSnapshots([{ store: copy }]);
    expect(Object.keys(ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }).profiles)).toEqual([
      "anthropic:via:cliproxy:a1",
    ]);
    expect(await offerDefaultModelMove()).toBe(false);
    expect(offers()).toEqual([]);
  });

  it("isn't raised when the default changes while a key is read", async () => {
    vault.items = { "key-item": "sk-ant-api03-test" }; // secret-scan-ok: inert fixture
    install({
      profiles: { "anthropic:via:cliproxy:a1": routerAccount([from, to]), "anthropic:direct": inVault("key-item") },
    });
    const meanwhile = vi.fn(() => writeRoutingTable({ default: { models: [FALLBACK] } }));
    vault.meanwhile = meanwhile;
    expect(await offerDefaultModelMove()).toBe(false);
    expect(meanwhile).toHaveBeenCalled();
    expect(offers()).toEqual([]);
  });

  it("leaves out a pool that doesn't allow Arc's own chats", async () => {
    install({
      profiles: {
        ...LISTED,
        "anthropic:via:cliproxy:b1": { ...routerAccount([from]), ...via("b1") } as AuthProfileCredential,
      },
    });
    pool("default", ["anthropic:via:cliproxy:b1"], undefined, ["claude"]);
    pool("work", Object.keys(LISTED));
    const entry = await raised();
    writeRoutingTable({ default: { models: [NEW] } });
    flushRouterCaches();
    expect((await respond(entry, SWITCH)).request?.outcome).toContain("New chats here start on Opus 5.6.");
  });

  it.each<[string, Setup, (() => void)?]>([
    ["the catalogue still recommends the older model", {}, () => recommendMovedModel({ recommended: from })],
    [
      "the connection doesn't list the newer model",
      { profiles: { "anthropic:via:cliproxy:a1": routerAccount([from]) } },
    ],
    ["there is no saved default", { table: {} }],
    ["the default is Auto", { table: { default: { auto: true, models: [OLD] } } }],
    ["the default starts on another model", { table: { default: { models: [FALLBACK, OLD] } } }],
    ["the newer model already leads", { table: { default: { models: [NEW, OLD] } } }],
    ["the default names an account that isn't there", { table: { default: { models: [`${OLD}@anthropic:gone`] } } }],
    ["the operator keeps the newer model out of automatic use", {}, () => setModelNotRoutable(NEW, true)],
    ["chats don't start on the older model, which is kept out too", {}, () => setModelNotRoutable(OLD, true)],
    [
      "new installs on that provider still start on the older model",
      {
        profiles: { "opencode:key": { type: "api_key", provider: "opencode", key: "test-key" } }, // secret-scan-ok: inert fixture
        table: { default: { models: [`opencode/${from}`] } },
      },
      () => noteModelServedByAccount({ provider: "opencode", modelId: to, profileId: "opencode:key" }),
    ],
    [
      "another pool on the default has only accounts that lack the newer model",
      {
        profiles: {
          ...LISTED,
          "anthropic:via:cliproxy:b1": { ...routerAccount([from]), ...via("b1") } as AuthProfileCredential,
        },
      },
      () => {
        pool("default", Object.keys(LISTED));
        pool("work", ["anthropic:via:cliproxy:b1"]);
      },
    ],
    [
      "a plan's account lacks the newer model and a key would pay for it",
      { profiles: { "anthropic:via:cliproxy:a1": routerAccount([from]), "anthropic:key": KEY } },
      () => noteModelServedByAccount({ provider: "anthropic", modelId: to, profileId: "anthropic:key" }),
    ],
    [
      "the default names a plan's account that is used only when picked, and a key would pay beside it",
      {
        profiles: { "anthropic:via:cliproxy:a1": routerAccount([from, to]), "anthropic:key": KEY, ...LACKS },
        table: { default: { models: [`${OLD}@anthropic:via:cliproxy:b1`] } },
        place: { "anthropic:via:cliproxy:b1": "not_routable" },
      },
    ],
    [
      "another plan's account has the newer model, but the first one's work could still reach a key",
      {
        profiles: {
          "anthropic:via:cliproxy:a1": routerAccount([from]),
          "anthropic:via:cliproxy:b1": { ...routerAccount([from, to]), ...via("b1") } as AuthProfileCredential,
          "anthropic:key": KEY,
        },
      },
    ],
    [
      "the only pool has a model order of its own",
      { profiles: LISTED, table: { lists: { mine: { models: [OLD] } }, default: { models: [OLD] } } },
      () => pool("default", Object.keys(LISTED), "mine"),
    ],
  ])("is not raised when %s", async (_name, setup, then) => {
    install(setup);
    then?.();
    expect(await offerDefaultModelMove()).toBe(false);
    expect(offers()).toEqual([]);
  });

  it("is raised for a pool that follows the default beside one that doesn't", async () => {
    install({ table: { lists: { mine: { models: [OLD] } }, default: { models: [OLD] } } });
    pool("default", [], "mine");
    pool("work", ["anthropic:via:cliproxy:a1"]);
    expect(await offerDefaultModelMove()).toBe(true);
  });
});

describe("what an answer does", () => {
  it("switches in place, keeps the fallbacks, the account and the level, and marks where the default came from", async () => {
    const account = "anthropic:via:cliproxy:a1";
    install({
      table: {
        lists: { main: { label: "Main", models: [`${OLD}@${account}[xhigh,harness=arc]`, FALLBACK, NEW] } },
        default: { list: "main" },
        providerOrder: ["anthropic"],
      },
    });
    const reply = await respond(await raised(), SWITCH);
    expect(reply).toMatchObject({
      ok: true,
      request: {
        status: "answered",
        answer: SWITCH,
        outcome: `Your default is now Opus 5.6. Change it back ${WHERE}`,
      },
    });
    expect(readRoutingTable()).toMatchObject({
      lists: {
        main: {
          label: "Main",
          models: [`${NEW}@${account}[xhigh,harness=arc]`, FALLBACK, NEW],
        },
      },
      default: { list: "main" },
      defaultFromOffer: NEW,
      providerOrder: ["anthropic"],
    });
    // The Inbox's history reads the same sentence later.
    const history = await call("operator.inboxListAll", { view: "history" });
    expect((history as unknown as { requests: OperatorRequest[] }).requests[0].outcome).toBe(reply.request?.outcome);
  });

  it.each([
    [
      [OLD, `${NEW}[low]`, FALLBACK],
      [`${NEW}[low]`, FALLBACK],
    ],
    [
      [`${OLD}[max]`, `${NEW}[low]`, FALLBACK],
      [`${NEW}[max]`, FALLBACK],
    ],
  ])("lists the newer model once when it was already a fallback, at a level someone set: %j", async (models, moved) => {
    install({ table: { default: { models } } });
    await respond(await raised(), SWITCH);
    expect(readRoutingTable().default).toEqual({ models: moved });
  });

  it("leaves the older model where someone listed it further down", async () => {
    const account = "anthropic:via:cliproxy:a1";
    install({ table: { default: { models: [`${OLD}[max]`, FALLBACK, `${OLD}[low]`, `${OLD}@${account}`] } } });
    await respond(await raised(), SWITCH);
    expect(readRoutingTable().default).toEqual({
      models: [`${NEW}[max]`, FALLBACK, `${OLD}[low]`, `${OLD}@${account}`],
    });
  });

  it("copies a level set for the older model as its own default, and leaves its row", async () => {
    install({
      config: { agents: { list: [{ id: "main" }], defaults: { models: { [OLD]: { params: { thinking: "max" } } } } } },
    });
    await respond(await raised(), SWITCH);
    expect([levelOf(OLD), levelOf(NEW)]).toEqual(["max", "max"]);
  });

  it("leaves a level the newer model already has", async () => {
    const models = { [OLD]: { params: { thinking: "max" } }, [NEW]: { params: { thinking: "low" } } };
    install({ config: { agents: { list: [{ id: "main" }], defaults: { models } } } });
    await respond(await raised(), SWITCH);
    expect([levelOf(OLD), levelOf(NEW)]).toEqual(["max", "low"]);
  });

  it("changes nothing on Keep", async () => {
    install({
      config: { agents: { list: [{ id: "main" }], defaults: { models: { [OLD]: { params: { thinking: "max" } } } } } },
    });
    const before = [JSON.stringify(readRoutingTable()), fs.readFileSync(configFile, "utf8")];
    const reply = await respond(await raised(), KEEP);
    expect(reply.request?.outcome).toBe(`Your default is still Opus 5.5. Switch later ${WHERE}`);
    expect([JSON.stringify(readRoutingTable()), fs.readFileSync(configFile, "utf8")]).toEqual(before);
  });

  it.each<[string, ModelRoutingConfig, string]>([
    ["another model", { default: { models: ["anthropic/claude-haiku-5-5", OLD] } }, "Haiku 5.5"],
    ["the newer model already", { default: { models: [NEW, FALLBACK] } }, "Opus 5.6"],
    ["Auto", { default: { auto: true } }, "the model Auto picks"],
  ])("changes nothing when the default was changed meanwhile to %s, and says so", async (_name, changed, name) => {
    for (const answer of [SWITCH, KEEP]) {
      install();
      const entry = await raised();
      writeRoutingTable(changed);
      flushRouterCaches();
      const reply = await respond(entry, answer);
      expect(reply.request?.outcome).toBe(
        `Nothing was changed, because the default model was changed after this was sent. New chats here start on ${name}. Change it ${WHERE}`,
      );
      expect(readRoutingTable().default).toEqual(changed.default);
    }
  });

  it("names the changed default, not the model of a pool with an order of its own", async () => {
    install({ table: { lists: { mine: { models: [OLD] } }, default: { models: [OLD] } } });
    pool("default", ["anthropic:via:cliproxy:a1"], "mine");
    pool("work", ["anthropic:via:cliproxy:a1"]);
    const entry = await raised();
    writeRoutingTable({ lists: { mine: { models: [OLD] } }, default: { models: [NEW] } });
    flushRouterCaches();
    expect((await respond(entry, SWITCH)).request?.outcome).toContain("New chats here start on Opus 5.6.");
  });

  it("still switches when only the fallbacks changed meanwhile", async () => {
    install();
    const entry = await raised();
    writeRoutingTable({ default: { models: [OLD, "kimi/kimi-k3"] } });
    await respond(entry, SWITCH);
    expect(readRoutingTable().default).toEqual({ models: [NEW, "kimi/kimi-k3"] });
  });

  it.each<[string, () => void | Promise<void>]>([
    [
      "a rule",
      () =>
        writeRoutingTable({
          ...readRoutingTable(),
          rules: [{ id: "r", when: [{ provider: "agent", value: "writer" }], use: { list: "main" } }],
        }),
    ],
    ["a pool", () => pool("work", [], "main")],
    ["a chat", () => setSessionRoute("agent:main:main", { list: "main" }, "operator").then(() => {})],
    ["a coding harness", () => writeHarnessPoolValue("claude", { accounts: [], routingProfile: "main" })],
    ["a coding harness whose saved settings can't be read", () => writeHarnessPoolValue("claude", "damaged")],
  ])("leaves the list alone when %s runs on it too", async (_name, share) => {
    install({ table: { lists: { main: { models: [OLD, FALLBACK] } }, default: { list: "main" } } });
    await share();
    await respond(await raised(), SWITCH);
    expect(readRoutingTable().lists).toEqual({ main: { models: [OLD, FALLBACK] } });
    expect(readRoutingTable().default).toEqual({ models: [NEW, FALLBACK] });
  });

  it("moves the list when a coding harness runs on another one", async () => {
    install({ table: { lists: { main: { models: [OLD, FALLBACK] } }, default: { list: "main" } } });
    writeHarnessPoolValue("claude", { accounts: [], routingProfile: "other" });
    await respond(await raised(), SWITCH);
    expect(readRoutingTable()).toMatchObject({
      lists: { main: { models: [NEW, FALLBACK] } },
      default: { list: "main" },
    });
  });

  describe("with an account named on the default", () => {
    const [A1, A2] = ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"];
    const two = { [A1]: routerAccount([from, to]), [A2]: { ...routerAccount([from, to]), ...via("a2") } };
    const named = (agentNamed?: Record<string, string[]>) =>
      ({
        default: { models: [`${OLD}@${A1}`, FALLBACK] },
        ...(agentNamed ? { agentNamed } : {}),
      }) as ModelRoutingConfig;
    function keepForPicks(id: string): void {
      const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      store.accountPlace = { ...store.accountPlace, [id]: "not_routable" };
      saveAuthProfileStore(store);
      flushRouterCaches();
    }

    it.each([
      ["the operator's entry stays the operator's", undefined, undefined],
      ["an agent's entry stays the agent's", { default: [`${OLD}@${A1}`] }, { default: [`${NEW}@${A1}`] }],
    ])("%s", async (_name, before, after) => {
      install({ profiles: two, table: named(before) });
      await respond(await raised(), SWITCH);
      expect(readRoutingTable().default).toEqual({ models: [`${NEW}@${A1}`, FALLBACK] });
      expect(readRoutingTable().agentNamed).toEqual(after);
    });

    it("switches the operator's entry when the account is kept for picks meanwhile", async () => {
      install({ profiles: two, table: named() });
      const entry = await raised();
      keepForPicks(A1);
      await respond(entry, SWITCH);
      expect(readRoutingTable().default).toEqual({ models: [`${NEW}@${A1}`, FALLBACK] });
    });

    it("doesn't switch an agent's entry onto an account kept for picks meanwhile", async () => {
      install({ profiles: two, table: named({ default: [`${OLD}@${A1}`] }) });
      const entry = await raised();
      keepForPicks(A1);
      expect(await respond(entry, SWITCH)).toMatchObject({ ok: false, error: "not_saved" });
      expect(readRoutingTable().default).toEqual({ models: [`${OLD}@${A1}`, FALLBACK] });
      expect(getOperatorRequest(entry.id)?.status).toBe("pending");
    });
  });

  // The rule on bills again (`newDefaultWouldBill`), for a key added while the offer waits.
  it("changes nothing when it would now put work on a bill, and says so", async () => {
    install({ config: OLD_AT_MAX });
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    const entry = await raised();
    store.profiles["anthropic:via:cliproxy:a1"] = routerAccount([from]);
    store.profiles["anthropic:key"] = KEY;
    store.arcUse = { ...store.arcUse, "anthropic:key": store.arcUse!["anthropic:via:cliproxy:a1"] };
    store.accountPlace = { ...store.accountPlace, "anthropic:key": "routable" };
    saveAuthProfileStore(store);
    pool("default", ["anthropic:via:cliproxy:a1", "anthropic:key"]);
    flushRouterCaches();
    expect((await respond(entry, SWITCH)).request?.outcome).toBe(
      `Nothing was changed, because Opus 5.6 would now run on an account that adds to your bill: the one that covers Opus 5.5 doesn't have it. Your default is still Opus 5.5. To move anyway, change the default ${WHERE}`,
    );
    expect(readRoutingTable()).toMatchObject({ default: { models: [OLD, FALLBACK] } });
    expect(readRoutingTable().defaultFromOffer).toBeUndefined();
    expect(levelOf(NEW)).toBeUndefined();
    expect(getOperatorRequest(entry.id)?.status).not.toBe("pending");
  });

  // The limit on direct Claude sign-ins again (`heldByDirectSignIn`), for one added while the offer waits.
  function connect(account: AuthProfileCredential): void {
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    store.profiles["anthropic:direct"] = account;
    saveAuthProfileStore(store);
    pool("default", ["anthropic:via:cliproxy:a1", "anthropic:direct"]);
    flushRouterCaches();
  }

  it.each([
    ["a sign-in", SIGN_IN],
    ["a setup token saved as an API key", inVault("token-item")],
  ])("changes nothing when Claude was signed in directly meanwhile, with %s, and says so", async (_name, account) => {
    vault.items = { "token-item": "sk-ant-oat01-test" }; // secret-scan-ok: inert fixture
    install({ config: OLD_AT_MAX });
    const entry = await raised();
    connect(account);
    expect((await respond(entry, SWITCH)).request?.outcome).toBe(
      `Nothing was changed, because your default can now use a direct Claude sign-in, and Arc doesn't make this switch for those yet. Your default is still Opus 5.5. To move yourself, try Opus 5.6 in one chat first, then change the default ${WHERE}`,
    );
    expect(readRoutingTable()).toMatchObject({ default: { models: [OLD, FALLBACK] } });
    expect(readRoutingTable().defaultFromOffer).toBeUndefined();
    expect(levelOf(NEW)).toBeUndefined();
    expect(getOperatorRequest(entry.id)?.status).not.toBe("pending");
    expect(await offerDefaultModelMove()).toBe(true);
    expect(offers()).toHaveLength(1);

    install();
    const kept = await raised();
    connect(account);
    expect((await respond(kept, KEEP)).request?.outcome).toContain("Your default is still Opus 5.5. Switch later");
  });

  it("stays open while a key added meanwhile can't be read, and switches once it is seen to be a real one", async () => {
    install();
    const entry = await raised();
    connect(inVault("key-item"));
    expect(await respond(entry, SWITCH)).toMatchObject({ ok: false, error: "not_saved" });
    expect(readRoutingTable().default).toEqual({ models: [OLD, FALLBACK] });
    expect(getOperatorRequest(entry.id)?.status).toBe("pending");

    vault.items = { "key-item": "sk-ant-api03-test" }; // secret-scan-ok: inert fixture
    expect((await respond(entry, SWITCH)).request?.outcome).toContain("Your default is now Opus 5.6.");
    expect(readRoutingTable().default).toEqual({ models: [NEW, FALLBACK] });
  });

  it("names the default as it stands when it changes while the accounts are checked", async () => {
    vault.items = { "token-item": "sk-ant-oat01-test" }; // secret-scan-ok: inert fixture
    install();
    const entry = await raised();
    connect(inVault("token-item"));
    vault.meanwhile = () => writeRoutingTable({ default: { models: [FALLBACK] } });
    expect((await respond(entry, SWITCH)).request?.outcome).toContain("Nothing was changed, because the default model");
    expect(readRoutingTable().default).toEqual({ models: [FALLBACK] });
  });

  it("stays open when the level can't be copied, with the default as it was, and works on the next try", async () => {
    install({ config: OLD_AT_MAX });
    const entry = await raised();
    configWrite.fails = "before";
    expect(await respond(entry, SWITCH)).toMatchObject({ ok: false, error: "not_saved" });
    expect(readRoutingTable().default).toEqual({ models: [OLD, FALLBACK] });
    expect(getOperatorRequest(entry.id)?.status).toBe("pending");

    configWrite.fails = undefined;
    expect((await respond(entry, SWITCH)).ok).toBe(true);
    expect(levelOf(NEW)).toBe("max");
  });

  it("counts a level that was written as copied, though what follows the write failed", async () => {
    install({ config: OLD_AT_MAX });
    const entry = await raised();
    configWrite.fails = "after";
    expect((await respond(entry, SWITCH)).request?.outcome).toContain("Your default is now Opus 5.6.");
    expect(readRoutingTable().default).toEqual({ models: [NEW, FALLBACK] });
    expect(levelOf(NEW)).toBe("max");
  });

  it("leaves a change made while the level was being copied, and takes the level back", async () => {
    install({ config: OLD_AT_MAX });
    const entry = await raised();
    configWrite.meanwhile = () => writeRoutingTable({ default: { models: [FALLBACK] } });
    expect((await respond(entry, SWITCH)).request?.outcome).toContain("Nothing was changed, because the default model");
    expect(readRoutingTable().default).toEqual({ models: [FALLBACK] });
    expect(levelOf(NEW)).toBeUndefined();
  });

  it("finishes a switch a restart cut off after the level was copied", async () => {
    install({ config: OLD_AT_MAX });
    const entry = await raised();
    const models = { ...OLD_AT_MAX.agents.defaults.models, [NEW]: { params: { thinking: "max" } } };
    fs.writeFileSync(configFile, JSON.stringify({ agents: { ...OLD_AT_MAX.agents, defaults: { models } } }));
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    expect((await respond(entry, SWITCH)).request?.outcome).toContain("Your default is now Opus 5.6.");
    expect(readRoutingTable().default).toEqual({ models: [NEW, FALLBACK] });
    expect(levelOf(NEW)).toBe("max");
  });

  it("takes a level it couldn't take back at first back on the next failed try", async () => {
    install({ config: OLD_AT_MAX });
    const entry = await raised();
    setModelNotRoutable(NEW, true);
    // The copy lands, and the write that would take it back doesn't.
    configWrite.meanwhile = () => {
      configWrite.meanwhile = undefined;
      configWrite.failsNext = "before";
    };
    expect(await respond(entry, SWITCH)).toMatchObject({ ok: false, error: "not_saved" });
    expect(levelOf(NEW)).toBe("max");
    configWrite.fails = undefined;
    expect(await respond(entry, SWITCH)).toMatchObject({ ok: false, error: "not_saved" });
    expect(levelOf(NEW)).toBeUndefined();
  });

  it("stays open when the routing table refuses the change, copies no level, and works on the next try", async () => {
    install({ config: OLD_AT_MAX });
    const entry = await raised();
    // The write itself refuses a chain with a model the operator keeps out of automatic use.
    setModelNotRoutable(NEW, true);
    const reply = await respond(entry, SWITCH);
    expect(reply).toMatchObject({
      ok: false,
      error: "not_saved",
      message: `Arc couldn't save the change. Your default is still Opus 5.5. Try again, or change it ${WHERE}`,
    });
    expect(getOperatorRequest(entry.id)?.status).toBe("pending");
    expect(readRoutingTable().default).toEqual({ models: [OLD, FALLBACK] });
    expect(loadConfig().agents?.defaults?.models?.[NEW]).toBeUndefined();

    setModelNotRoutable(NEW, false);
    expect((await respond(entry, SWITCH)).ok).toBe(true);
    expect(readRoutingTable().default).toEqual({ models: [NEW, FALLBACK] });
  });
});

describe("who may answer", () => {
  it("refuses the operator's own chat on a channel, where anyone can put a button under their finger", async () => {
    install();
    const entry = await raised();
    expect(
      await respondToOperatorRequest({
        requestId: entry.id,
        answer: SWITCH,
        via: "telegram",
        answeredAsOperator: true,
      }),
    ).toMatchObject({ ok: false, error: "operator_only" });
    expect(getOperatorRequest(entry.id)?.status).toBe("pending");
    expect(readRoutingTable().default).toEqual({ models: [OLD, FALLBACK] });
  });

  it("refuses a cancel or a close from Arc's own code, such as a failed flow question's clean-up", async () => {
    install();
    const entry = await raised();
    // What a flow's ask does with the entry id in its metadata when it ends (`handleFlowAskTerminal`).
    expect(await cancelOperatorRequest({ requestId: entry.id, reason: "flow_ask_failed:boom" })).toMatchObject({
      ok: false,
      error: "operator_only",
    });
    expect(await closeOperatorRequest({ requestId: entry.id, outcome: "done" })).toMatchObject({
      ok: false,
      error: "operator_only",
    });
    expect(getOperatorRequest(entry.id)?.status).toBe("pending");
    expect((await call("operator.cancelRequest", { requestId: entry.id })).ok).toBe(true);
  });

  it.each(NOT_THE_OPERATOR)("refuses %s, and leaves the offer open and the default as it was", async (_name, as) => {
    install();
    const entry = await raised();
    expect(await respond(entry, SWITCH, as)).toMatchObject({ ok: false, error: "operator_only" });
    expect(await call("operator.dismissRequest", { requestId: entry.id, undoWindowMs: 0 }, as)).toMatchObject({
      ok: false,
      error: "operator_only",
    });
    expect(await call("operator.cancelRequest", { requestId: entry.id }, as)).toMatchObject({
      ok: false,
      error: "operator_only",
    });
    expect(getOperatorRequest(entry.id)?.status).toBe("pending");
    expect(readRoutingTable().default).toEqual({ models: [OLD, FALLBACK] });
    expect((await respond(entry, SWITCH)).ok).toBe(true);
  });

  it("takes only its own choices", async () => {
    install();
    const entry = await raised();
    expect(await respond(entry, "yes please")).toMatchObject({ ok: false, error: "not_an_option" });
    expect(getOperatorRequest(entry.id)?.status).toBe("pending");
  });

  it("does nothing for an entry someone else made to look like the offer", async () => {
    install();
    await raised();
    const { requestId } = await askOperator({
      question: "Lunch?",
      source: { kind: "system", id: DEFAULT_MODEL_MOVE_ENTRY, label: "Arc" },
      options: [SWITCH, KEEP],
    });
    const forged = getOperatorRequest(requestId);
    expect(forged && (await respond(forged, SWITCH))).toMatchObject({ ok: false, error: "not_the_offer" });
    expect(readRoutingTable().default).toEqual({ models: [OLD, FALLBACK] });
  });

  it("carries out one of two answers given at once, and says which to the other", async () => {
    install({
      config: { agents: { list: [{ id: "main" }], defaults: { models: { [OLD]: { params: { thinking: "max" } } } } } },
    });
    const entry = await raised();
    const [first, second, dismissal] = await Promise.all([
      respond(entry, SWITCH),
      respond(entry, KEEP),
      call("operator.dismissRequest", { requestId: entry.id }),
    ]);
    expect(first.ok).toBe(true);
    expect([second.error, dismissal.error]).toEqual(["answer_in_progress", "answer_in_progress"]);
    expect(getOperatorRequest(entry.id)).toMatchObject({ status: "answered", answer: SWITCH });
    expect(readRoutingTable().default).toEqual({ models: [NEW, FALLBACK] });
  });
});

describe("gateway boot wiring", () => {
  it("does not start the boot job, while keeping the answer handler registered", () => {
    const source = fs.readFileSync(new URL("./server.impl.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/["']default-model-move["']/);
    expect(source).not.toMatch(/\brunDefaultModelMove\b/);
    expect(source).not.toMatch(/\bofferDefaultModelMove\b/);
    const registerAt = source.indexOf("registerDefaultModelMoveAnswer();");
    const registrationsAt = source.indexOf("installPlayerOneRegistrations(");
    expect(registerAt).toBeGreaterThan(-1);
    expect(registrationsAt).toBeGreaterThan(-1);
    expect(registerAt).toBeLessThan(registrationsAt);
  });

  it("still settles an already-open offer with only the answer handler registered", async () => {
    install();
    const { requestId } = await askOperator({
      question: "Switch your default model to Opus 5.6?",
      source: { kind: "system", id: DEFAULT_MODEL_MOVE_ENTRY, label: "Arc", projectId: DEFAULT_PROJECT_ID },
      dedupeKey: `${DEFAULT_MODEL_MOVE_ENTRY}:${to}`,
      options: [SWITCH, KEEP],
    });
    closeOrchestrationDb();
    registerDefaultModelMoveAnswer();
    const open = getOperatorRequest(requestId);
    expect(open?.status).toBe("pending");
    if (!open) {
      throw new Error("expected open offer");
    }
    const reply = await respond(open, SWITCH);
    expect(reply.ok).toBe(true);
    expect(reply.request?.outcome).toContain("Your default is now Opus 5.6.");
    expect(getOperatorRequest(requestId)?.status).toBe("answered");
    expect(readRoutingTable()).toMatchObject({ default: { models: [NEW, FALLBACK] }, defaultFromOffer: NEW });
  });
});

describe("a waiting 4.1.1 offer after the shipped catalogue supersedes Opus 5.5", () => {
  it.each([SWITCH, KEEP])("leaves the migrated default on Opus 5.6 and reports it cleanly on %s", async (choice) => {
    install({ config: OLD_AT_MAX });
    const entry = await raised();

    replaceCatalogue(bundledCatalogue());
    await migrateSupersededRoutingChains();
    flushRouterCaches();

    expect(await offerDefaultModelMove()).toBe(false);
    const reply = await respond(entry, choice);
    expect(reply).toMatchObject({ ok: true, request: { status: "answered", answer: choice } });
    expect(reply.request?.outcome).toBe(
      `Nothing was changed, because the default model was changed after this was sent. New chats here start on Opus 5.6. Change it ${WHERE}`,
    );
    expect(readRoutingTable().default).toEqual({ models: [NEW, FALLBACK] });
    expect(readRoutingTable().defaultFromOffer).toBeUndefined();
    expect(levelOf(NEW)).toBeUndefined();
  });
});
