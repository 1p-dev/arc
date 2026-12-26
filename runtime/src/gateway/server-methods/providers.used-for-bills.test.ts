/**
 * What `providers.usedFor` says can add to a bill beside an account's own billing, on a real credential store and
 * routing store: the Accounts page's line reads it and works out nothing itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";

vi.mock("./kind-positions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./kind-positions.js")>()),
  currentProviderOrders: vi.fn(async () => new Map()),
}));
const discovered = vi.hoisted(() => ({ ollama: [] as Array<{ id: string }> }));
vi.mock("../../agents/providers/discovery-cache.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/providers/discovery-cache.js")>();
  return {
    ...actual,
    getDiscoveredModels: (id: string) => (id === "ollama" ? discovered.ollama : actual.getDiscoveredModels(id)),
  };
});
vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  readProviderFamilyHarnessesWithPlugin: ({ provider }: { provider: string }) =>
    provider === "anthropic" ? ["claude"] : [],
}));

const {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore: saveStore,
} = await import("../../agents/auth-profiles/store.js");
const { defaultAgentHarnessRow, setAgentHarness } = await import("../../agents/agent-harness/store.js");
const { listAccountPools, writeAccountPool, writeAgentPool } = await import("../../agents/routing/pools-store.js");
const { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } =
  await import("../../player-one-db/database.js");
const { DEFAULT_PROJECT_ID } = await import("../../projects/pool-read.js");
const { credentialIdentity } = await import("../harness-pool/credential-identity.js");
const { writeHarnessPoolRecord } = await import("../harness-pool/list-store.js");
const { closeRoutingStore, setModelSwitch, setRoutingDbPathForTests } = await import("../../agents/routing/store.js");
const { currentProviderOrders, providerOrdersOfKinds } = await import("./kind-positions.js");
const { providerPlacesHandlers } = await import("./providers-places.js");

const AT = "2026-12-01T00:00:00.000Z";
const SINCE = Date.parse(AT);
const key = (provider: string) => ({ type: "api_key" as const, provider, key: `fixture-${provider}` }); // secret-scan-ok

const saveAuthProfileStore = (store: AuthProfileStore) => saveStore(store, resolvePlayerOneCodingAgentDir());

type Row = {
  kind: string;
  routable: boolean;
  canBill: boolean;
  billingModels?: string[];
  harnessBills?: true;
  harnessUnread?: true;
  chargesPastPlan?: true;
};

async function rowOf(profileId: string, kind = "chat"): Promise<Row | undefined> {
  clearRuntimeAuthProfileStoreSnapshots();
  const respond = vi.fn();
  await providerPlacesHandlers["providers.usedFor"]({
    params: { profileId },
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "1", method: "providers.usedFor" },
    isWebchatConnect: () => false,
  } as never);
  const [ok, result] = respond.mock.calls[0] as [boolean, { rows: Row[] }];
  expect(ok).toBe(true);
  return result.rows.find((row) => row.kind === kind);
}

beforeEach(() => {
  setRoutingDbPathForTests(":memory:");
  setPlayerOneDbPathForTests(":memory:");
});
afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  clearRuntimeAuthProfileStoreSnapshots();
});

describe("a router on Flat rate or Free with one model on Pay per use", () => {
  const ROUTER = "my-router:default";
  const set = (mode: "flat_rate" | "free" | "pay_per_use") => ({ mode, by: "operator" as const, at: AT });

  function router(
    yes: "pay_per_use" | "in_your_plan" | undefined,
    mode: "flat_rate" | "free" = "flat_rate",
  ): AuthProfileStore {
    return {
      version: 1,
      ...(yes ? { accountYesSince: SINCE } : {}),
      profiles: { [ROUTER]: key("my-router") },
      accountPlace: { [ROUTER]: "routable" },
      accountKindPlaces: { [ROUTER]: { places: { "image-generation": "routable" } } },
      ...(yes
        ? {
            accountYes: {
              [ROUTER]: Object.fromEntries(
                ["chat", "image-generation"].map((kind) => [
                  kind,
                  { by: "operator" as const, at: SINCE, via: "page" as const, phrase: yes },
                ]),
              ),
            },
          }
        : {}),
      ownerBilling: {
        [ROUTER]: { default: set(mode), models: { "Paid-Y": set("pay_per_use"), "free-x": set("free") } },
      },
    };
  }

  it.each(["flat_rate", "free"] as const)("names the model Arc uses by itself (%s)", async (mode) => {
    await withStateDirEnv("used-for-bills-", async () => {
      saveAuthProfileStore(router("pay_per_use", mode));
      expect(await rowOf(ROUTER)).toMatchObject({ routable: true, canBill: false, billingModels: ["Paid-Y"] });
      saveAuthProfileStore(router(undefined, mode));
      expect(await rowOf(ROUTER)).toMatchObject({ billingModels: ["Paid-Y"] });
    });
  });

  it("names none while the model waits for a yes, or the operator blocked it", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      saveAuthProfileStore(router("in_your_plan"));
      expect(await rowOf(ROUTER)).toMatchObject({ routable: true });
      expect(await rowOf(ROUTER)).not.toHaveProperty("billingModels");

      saveAuthProfileStore(router("pay_per_use"));
      setModelSwitch("chat", "my-router/paid-y", "never");
      expect(await rowOf(ROUTER)).not.toHaveProperty("billingModels");
    });
  });

  it("names it while the account rests, and not once the account is turned off", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      const soon = Date.now() + 3_600_000;
      saveAuthProfileStore({ ...router("pay_per_use"), usageStats: { [ROUTER]: { cooldownUntil: soon } } });
      expect(await rowOf(ROUTER)).toMatchObject({ billingModels: ["Paid-Y"] });
      // A rest doesn't make one that waits for a yes, or that the operator blocked, a model Arc uses.
      saveAuthProfileStore({ ...router("in_your_plan"), usageStats: { [ROUTER]: { cooldownUntil: soon } } });
      expect(await rowOf(ROUTER)).not.toHaveProperty("billingModels");
      setModelSwitch("chat", "my-router/paid-y", "never");
      saveAuthProfileStore({ ...router("pay_per_use"), usageStats: { [ROUTER]: { cooldownUntil: soon } } });
      expect(await rowOf(ROUTER)).not.toHaveProperty("billingModels");
      setModelSwitch("chat", "my-router/paid-y", null);
      saveAuthProfileStore({ ...router("pay_per_use"), operatorDisabled: { [ROUTER]: { setAt: SINCE } } });
      expect(await rowOf(ROUTER)).not.toHaveProperty("billingModels");
    });
  });

  it("names it for an account only Default Pool has, while that pool has no row of its own", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      saveAuthProfileStore(router("pay_per_use"));
      writeAccountPool({ id: "work", name: "work", isDefault: false, accountOrder: [], strategy: { kind: "inherit" } });
      expect(listAccountPools().map((pool) => pool.id)).toEqual(["work"]);
      expect(await rowOf(ROUTER)).toMatchObject({ billingModels: ["Paid-Y"] });
    });
  });

  it("names it for another kind only where that kind's automatic list has it", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      saveAuthProfileStore(router("pay_per_use"));
      const list = (automaticModels: string[]) =>
        vi
          .mocked(currentProviderOrders)
          .mockResolvedValueOnce(
            new Map([["image-generation", { automatic: ["my-router"], switchedOff: [], automaticModels }]]),
          );
      list(["my-router/other"]);
      expect(await rowOf(ROUTER, "image-generation")).not.toHaveProperty("billingModels");
      list(["my-router/paid-y"]);
      expect(await rowOf(ROUTER, "image-generation")).toMatchObject({ billingModels: ["Paid-Y"] });

      // The list is Default Pool's: for an account another pool has, that pool's own answer says.
      const pool = (id: string, accountOrder: string[]) =>
        writeAccountPool({ id, name: id, isDefault: id === "default", accountOrder, strategy: { kind: "inherit" } });
      pool("default", []);
      list([]);
      expect(await rowOf(ROUTER, "image-generation")).not.toHaveProperty("billingModels");
      pool("work", [ROUTER]);
      list([]);
      expect(await rowOf(ROUTER, "image-generation")).toMatchObject({ billingModels: ["Paid-Y"] });
      setModelSwitch("image-generation", "my-router/paid-y", "off");
      list([]);
      expect(await rowOf(ROUTER, "image-generation")).not.toHaveProperty("billingModels");
    });
  });
});

describe("a local Ollama whose cloud models bill", () => {
  const OLLAMA = "ollama:default";
  const CLOUD = "example-large:cloud";
  const ollama = (phrase: "pay_per_use" | "free"): AuthProfileStore => ({
    version: 1,
    accountYesSince: SINCE,
    profiles: { [OLLAMA]: { type: "api_key", provider: "ollama", key: "ollama-local" } }, // secret-scan-ok: the stand-in key
    accountPlace: { [OLLAMA]: "routable" },
    accountYes: { [OLLAMA]: { chat: { by: "operator", at: SINCE, via: "page", phrase } } },
  });

  beforeEach(() => {
    discovered.ollama = [{ id: "llama3.2:3b" }, { id: CLOUD }];
  });
  afterEach(() => {
    discovered.ollama = [];
  });

  it("names one Arc uses on the account's own yes, though no billing is set for it", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      saveAuthProfileStore(ollama("pay_per_use"));
      expect(await rowOf(OLLAMA)).toMatchObject({ routable: true, canBill: false, billingModels: [CLOUD] });
    });
  });

  it("names none while the yes was for the free account, since the cloud model still waits", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      saveAuthProfileStore(ollama("free"));
      expect(await rowOf(OLLAMA)).toMatchObject({ routable: true });
      expect(await rowOf(OLLAMA)).not.toHaveProperty("billingModels");
    });
  });
});

describe("a plan whose provider charges past what it includes", () => {
  const PLAN = "cloud-ollama:default";
  const plan = (id: string, place: "routable" | "not_routable"): AuthProfileStore => ({
    version: 1,
    profiles: { [id]: key(id.split(":")[0]) },
    accountPlace: { [id]: place },
    accountKindPlaces: { [id]: { places: {} } },
  });

  it("is marked on a use that is on, and not on one that is off", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      saveAuthProfileStore(plan(PLAN, "routable"));
      expect(await rowOf(PLAN)).toMatchObject({ routable: true, canBill: false, chargesPastPlan: true });
      saveAuthProfileStore(plan(PLAN, "not_routable"));
      expect(await rowOf(PLAN)).toMatchObject({ routable: false });
      expect(await rowOf(PLAN)).not.toHaveProperty("chargesPastPlan");
    });
  });

  it("isn't marked for a plan that charges nothing more", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      saveAuthProfileStore(plan("xiaomi-token-plan:default", "routable"));
      expect(await rowOf("xiaomi-token-plan:default")).toMatchObject({ routable: true, canBill: false });
      expect(await rowOf("xiaomi-token-plan:default")).not.toHaveProperty("chargesPastPlan");
    });
  });
});

describe("the models a kind uses automatically", () => {
  it("leaves out one the operator ignored, which its list still shows", () => {
    const row = (key: string, extra = {}) => ({ key, provider: "openai", usable: true, placed: false, ...extra });
    const lists = { routable: [row("openai/a"), row("openai/b", { ignored: true })], notRoutable: [], off: [] };
    const orders = providerOrdersOfKinds({ purposes: { embedding: { lists } } } as never);
    expect(orders.get("embedding")).toMatchObject({ automatic: ["openai"], automaticModels: ["openai/a"] });
  });
});

describe("an account a coding harness pays with from its own list", () => {
  const KEY = "openai:key";
  const ROUTER = "my-router:default";
  const COPY = "anthropic:via:my-router:a1";

  function accounts(extra: Partial<AuthProfileStore> = {}): void {
    saveAuthProfileStore({
      version: 1,
      accountYesSince: SINCE,
      profiles: {
        [KEY]: key("openai"),
        [ROUTER]: key("my-router"),
        [COPY]: {
          ...key("anthropic"),
          accountKind: "subscription",
          servedKinds: ["chat"],
          servedModels: ["claude-x"],
          via: { adapter: "cliproxy", connectionProfileId: ROUTER, prefix: "a1", ref: "r1", label: "My router" },
        },
      },
      accountPlace: { [KEY]: "not_routable", [ROUTER]: "not_routable" },
      ...extra,
    } as AuthProfileStore);
  }
  const pool = (id: string, accountOrder: string[]) =>
    writeAccountPool({ id, name: id, isDefault: id === "default", accountOrder, strategy: { kind: "inherit" } });
  function list(profileId: string, opts: { yes?: boolean; poolId?: string; fingerprint?: string } = {}): void {
    const store = ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
    const fingerprint = opts.fingerprint ?? credentialIdentity(store, profileId);
    writeHarnessPoolRecord("claude", {
      accounts: [
        {
          profileId,
          ...(opts.yes === false
            ? {}
            : { yes: { at: SINCE, via: "page", phrase: "pay_per_use", ...(fingerprint ? { fingerprint } : {}) } }),
        },
      ],
      ...(opts.poolId ? { poolId: opts.poolId } : {}),
    });
  }

  it.each([
    ["a key off for Chat, in Default Pool", KEY, [KEY, COPY]],
    ["a key in no pool", KEY, [COPY]],
    ["a router's own connection, with accounts synced behind it", ROUTER, [KEY, COPY]],
  ])("is marked on its chat row: %s", async (_case, profileId, members) => {
    await withStateDirEnv("used-for-bills-", async () => {
      accounts();
      pool("default", members);
      expect(await rowOf(profileId)).not.toHaveProperty("harnessBills");
      list(profileId);
      expect(await rowOf(profileId)).toMatchObject({ routable: false, harnessBills: true });
    });
  });

  it("is not marked without a yes that holds, or off in Arc", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      accounts();
      pool("default", [COPY]);
      list(KEY, { yes: false });
      expect(await rowOf(KEY)).not.toHaveProperty("harnessBills");
      list(KEY, { fingerprint: "key:another" });
      expect(await rowOf(KEY)).not.toHaveProperty("harnessBills");
      list(KEY);
      expect(await rowOf(KEY)).toMatchObject({ harnessBills: true });
      accounts({ arcUse: { [KEY]: { allowed: false, by: "operator", at: AT } } });
      expect(await rowOf(KEY)).not.toHaveProperty("harnessBills");
    });
  });

  it("is marked in a pool no project or agent has, since the operator can pick it for a chat", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      accounts();
      pool("default", [COPY]);
      list(KEY);
      pool("work", [KEY]);
      expect(await rowOf(KEY)).toMatchObject({ harnessBills: true });
      // No chat can use the pool, or the yes is for another key.
      const work = { id: "work", name: "work", isDefault: false, accountOrder: [KEY] };
      writeAccountPool({ ...work, strategy: { kind: "inherit" }, disabledKinds: { chat: true } });
      expect(await rowOf(KEY)).not.toHaveProperty("harnessBills");
      pool("work", [KEY]);
      list(KEY, { fingerprint: "key:another" });
      expect(await rowOf(KEY)).not.toHaveProperty("harnessBills");
    });
  });

  const perUse = (model = "claude-x") => ({
    ownerBilling: {
      [COPY]: { models: { [model]: { mode: "pay_per_use" as const, by: "operator" as const, at: AT } } },
    },
  });

  it("is marked for a plan account whose Pay per use model a harness reaches through its pool or its own list", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      accounts();
      pool("default", [KEY, COPY]);
      expect(await rowOf(COPY)).not.toHaveProperty("harnessBills");
      accounts(perUse());
      expect(await rowOf(COPY)).toMatchObject({ canBill: false, harnessBills: true });
      // The harness's own list: the plan account joins it by itself.
      list(KEY);
      expect(await rowOf(COPY)).toMatchObject({ harnessBills: true });
      // A model the account doesn't serve.
      accounts(perUse("claude-gone"));
      expect(await rowOf(COPY)).not.toHaveProperty("harnessBills");
      expect(await rowOf(COPY)).not.toHaveProperty("billingModels");
      accounts(perUse());
      // Bound to a pool that doesn't hold it, an ordinary agent's chat on the harness still pays from Default Pool.
      pool("work", []);
      list(KEY, { poolId: "work" });
      expect(await rowOf(COPY)).toMatchObject({ harnessBills: true });
      pool("default", [KEY]);
      expect(await rowOf(COPY)).not.toHaveProperty("harnessBills");
    });
  });

  it("follows the pool, and the models, of each agent on the harness", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      accounts(perUse());
      pool("default", []);
      pool("work", [COPY]);
      expect(await rowOf(COPY)).not.toHaveProperty("harnessBills");
      await setAgentHarness(defaultAgentHarnessRow("builder", "claude"));
      expect(await rowOf(COPY)).not.toHaveProperty("harnessBills");
      writeAgentPool("builder", "work");
      expect(await rowOf(COPY)).toMatchObject({ harnessBills: true });

      writeAgentPool("builder", "default");
      expect(await rowOf(COPY)).not.toHaveProperty("harnessBills");
    });
  });

  it("follows the pool of an ordinary agent, and of another harness's agent, whose chat runs on the harness", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      accounts(perUse());
      pool("default", []);
      pool("work", [COPY]);
      writeAgentPool("writer", "work");
      expect(await rowOf(COPY)).toMatchObject({ harnessBills: true });
      writeAgentPool("writer", "default");
      expect(await rowOf(COPY)).not.toHaveProperty("harnessBills");

      // An agent of Codex: with no pool of its own, Codex's pool pays for its chat on Claude Code.
      await setAgentHarness(defaultAgentHarnessRow("fixer", "codex"));
      expect(await rowOf(COPY)).not.toHaveProperty("harnessBills");
      writeHarnessPoolRecord("codex", { accounts: [], poolId: "work" });
      expect(await rowOf(COPY)).toMatchObject({ harnessBills: true });
    });
  });

  it("is marked for a Pay per use model only where an agent runs on its provider", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      accounts({
        ownerBilling: {
          [ROUTER]: {
            default: { mode: "flat_rate", by: "operator", at: AT },
            models: { "paid-y": { mode: "pay_per_use", by: "operator", at: AT } },
          },
        },
      });
      pool("default", [ROUTER]);
      expect(await rowOf(ROUTER)).not.toHaveProperty("harnessBills");
      // An agent whose own model is that provider's does run on it.
      await setAgentHarness({ ...defaultAgentHarnessRow("opener", "opencode"), model: "my-router/paid-y" });
      expect(await rowOf(ROUTER)).toMatchObject({ harnessBills: true });
    });
  });

  it("follows the pool the harness's chats are on", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      accounts();
      pool("default", [COPY]);
      pool("work", []);
      list(KEY, { poolId: "work" });
      expect(await rowOf(KEY)).not.toHaveProperty("harnessBills");
      pool("work", [KEY]);
      expect(await rowOf(KEY)).toMatchObject({ harnessBills: true });

      // Every project on a pool of its own that doesn't hold it: no chat of the harness reaches it.
      list(KEY);
      pool("work", []);
      expect(await rowOf(KEY)).toMatchObject({ harnessBills: true });
      getPlayerOneDb()
        .prepare(
          `INSERT OR REPLACE INTO projects (id, name, default_pool_id, allowed_pools_json, created_at, updated_at)
           VALUES (?, 'Default', 'work', '["work"]', ?, ?)`,
        )
        .run(DEFAULT_PROJECT_ID, SINCE, SINCE);
      expect(await rowOf(KEY)).not.toHaveProperty("harnessBills");
    });
  });

  it("says it can't tell while a project's pools can't be read, only for an account a harness could pay with", async () => {
    await withStateDirEnv("used-for-bills-", async () => {
      accounts(perUse());
      pool("default", []);
      const project = (allowed: string) =>
        getPlayerOneDb()
          .prepare(
            `INSERT OR REPLACE INTO projects (id, name, allowed_pools_json, created_at, updated_at)
             VALUES ('damaged', 'Damaged', ?, ?, ?)`,
          )
          .run(allowed, SINCE, SINCE);
      project('"not a list"');
      expect(await rowOf(COPY)).toMatchObject({ harnessUnread: true });
      expect(await rowOf(KEY)).not.toHaveProperty("harnessUnread");
      project("[]");
      expect(await rowOf(COPY)).not.toHaveProperty("harnessUnread");
    });
  });
});
