import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";

// A coding harness behind Arc's endpoint, on its built-in profile, when a row has taken its provider's default in this
// build (`defaultFrom`, so `defaultFromTaken` on the read row): the session starts on that row, and Claude Code's `opus`
// and `sonnet` names point at it, only once an account of the harness's list is known to offer it. Until then the rows
// that held the default and the names keep them. Every turn of a new or restarted session failed otherwise when the
// connection refused the new model or did not list it, since the endpoint lists a provider's rows by connection, not
// by model, and answers a refusal straight back (22 Dec 2026, 5.6 default review).

const rules = vi.hoisted(() => ({ blocked: new Set<string>() }));
vi.mock("../../agents/harness-model.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/harness-model.js")>()),
  resolveHarnessRoute: () => undefined,
  harnessRunsOnPlan: () => true,
  routableHarnessRef: () => (ref: string) => !rules.blocked.has(ref),
}));
vi.mock("./providers.js", () => ({ readHarnessPoolProviders: () => ["anthropic"] }));

const catalogue = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));
vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedRowsForProvider: (provider: string) =>
      provider === "anthropic" ? catalogue.rows.map((row) => ({ ...row, provider })) : [],
    // The catalogue's own translation into Claude Code's names, read from the fixture rows as applied.
    harnessModelIdFor: (harness: string, ref: string) => {
      const id = ref.slice(ref.lastIndexOf("/") + 1);
      const row = catalogue.rows.find((candidate) => candidate.id === id) as
        | { harnessNames?: Record<string, string> }
        | undefined;
      return harness === "claude" ? (row?.harnessNames?.claude ?? id) : id;
    },
    recommendedModelForProvider: (provider: string) =>
      provider === "anthropic"
        ? ((catalogue.rows.find((row) => row.recommended === true)?.id as string | undefined) ?? null)
        : null,
  };
});

const { applyDefaultFrom } = await import("../../catalog/catalogue-format.js");
const { readHarnessEndpointModels } = await import("./served-models.js");
const { harnessArcDefaultModel } = await import("./default-model.js");
const { claudeCodeModelEnvironment } = await import("../../agents/harnesses/claude.js");
const { clearModelAccountRefusals, noteModelRefusedByAccount, noteModelServedByAccount } =
  await import("../../canon/model-account-refusal.js");
const { recordAccountModelList, resetAccountModelListsForTests } =
  await import("../../agents/providers/router-account-lists.js");
const { holdHarnessSessionKey, resetHarnessSessionKeysForTests } =
  await import("../../seat-keys/harness-session-registry.js");
const { harnessSessionModelId } = await import("../../acp/control-plane/manager.runtime-controls.js");
const { harnessEndpointModelValue } = await import("../../agents/harnesses/endpoint.js");
const { chooseHarnessModel } = await import("../../agents/harness-model.js");
const { recordModelRefusedByAccount, isModelRefusedByAccount, isModelServedByAccount } =
  await import("../../canon/model-account-refusal.js");

const SIGN_IN = "anthropic:sign-in";
const OPUS_NEW = "claude-opus-5-6";
const OPUS_OLD = "claude-opus-5-5";
const SONNET_NEW = "claude-sonnet-5-6";
const SONNET_OLD = "claude-sonnet-5-5";

/** The published rows: the 5.5 rows hold the default and the names, and the 5.6 rows carry `defaultFrom` blocks. */
const published = [
  {
    id: OPUS_OLD,
    name: "Opus old",
    cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8 },
    grades: { power: 10, speed: 4 },
    releasedAt: "2026-09-22",
    recommended: true,
    alias: "opus",
    harnessNames: { claude: "opus", "claude-cli": "opus" },
  },
  {
    id: OPUS_NEW,
    name: "Opus new",
    cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8 },
    grades: { power: 10, speed: 4 },
    releasedAt: "2026-12-21",
    defaultFrom: {
      requires: "harness-default-evidence",
      recommended: true,
      alias: "opus",
      harnessNames: { claude: "opus", "claude-cli": "opus" },
    },
  },
  {
    id: "claude-fable-5-1",
    name: "Fable dear",
    cost: { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 20 },
    grades: { power: 9, speed: 3 },
  },
  {
    id: SONNET_OLD,
    name: "Sonnet old",
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 4 },
    grades: { power: 7, speed: 6 },
    releasedAt: "2026-09-28",
    alias: "sonnet",
    harnessNames: { claude: "sonnet", "claude-cli": "sonnet" },
  },
  {
    id: SONNET_NEW,
    name: "Sonnet new",
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 4 },
    grades: { power: 8, speed: 6 },
    releasedAt: "2026-12-21",
    defaultFrom: {
      requires: "harness-default-evidence",
      alias: "sonnet",
      harnessNames: { claude: "sonnet", "claude-cli": "sonnet" },
    },
  },
];

const listed = async () =>
  [OPUS_OLD, OPUS_NEW, "claude-fable-5-1", SONNET_OLD, SONNET_NEW].map((id) => ({
    model: { provider: "anthropic", id },
  }));

/** The harness's built-in profile, which follows the catalogue: the new default first, as the catalogue hoists it. */
const builtIn = () => ({
  profile: "claude-code",
  builtIn: true as const,
  followsCatalogue: true as const,
  models: [OPUS_NEW, OPUS_OLD, SONNET_NEW, SONNET_OLD].map((id) => ({ provider: "anthropic", id })),
  providers: ["anthropic"],
});

const account = { profileId: SIGN_IN, provider: "anthropic" } as never;
/** The stored accounts: a Claude sign-in and a key, both direct. */
const STORE = {
  version: 1,
  profiles: {
    [SIGN_IN]: { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: Date.now() + 3_600_000 },
    "anthropic:key": { type: "api_key", provider: "anthropic", key: "k" },
  },
} as never;

async function session(overrides: Partial<Parameters<typeof readHarnessEndpointModels>[0]> = {}) {
  return await readHarnessEndpointModels({
    harness: "claude",
    listServed: listed,
    readCandidates: builtIn,
    ready: () => true,
    store: STORE,
    readList: () => [account],
    ...overrides,
  });
}

/** What Claude Code is told to run, and what its `opus` and `sonnet` names reach, by bare id. */
function aliases(models: Awaited<ReturnType<typeof session>>) {
  const env = claudeCodeModelEnvironment(models);
  const bare = (id: string | undefined) => id?.replace(/^anthropic\//u, "");
  return {
    main: bare(env.ANTHROPIC_MODEL),
    opus: bare(env.ANTHROPIC_DEFAULT_OPUS_MODEL),
    sonnet: bare(env.ANTHROPIC_DEFAULT_SONNET_MODEL),
  };
}

beforeEach(() => {
  catalogue.rows = applyDefaultFrom(published as never, () => true) as never;
  clearModelAccountRefusals();
  resetAccountModelListsForTests();
});
afterEach(() => {
  rules.blocked.clear();
  clearModelAccountRefusals();
  resetAccountModelListsForTests();
  resetHarnessSessionKeysForTests();
});

/** A session whose served list is `models`, as the endpoint registry holds it, and what a pick of `ref` sends. */
function pick(models: Awaited<ReturnType<typeof session>>, ref: string) {
  const sessionKey = "agent:coder:acp:pick-test";
  const access = { token: "t", endpoints: {}, models } as never;
  holdHarnessSessionKey({ keyId: "k", sessionKey, harness: "claude", access });
  const asked = harnessSessionModelId("claude", sessionKey, ref);
  // On the translating surface the id goes qualified; either way it names the model, not a tier.
  return { asked, sent: harnessEndpointModelValue("claude", access, asked).replace(/^anthropic\//u, "") };
}

describe("a harness session on a row that took its provider's default", () => {
  it("starts on the row that held it, with the names, while nothing says an account offers the new one", async () => {
    // A new session, or one restarted by an update: nothing has served the new model since the process started.
    const models = await session();

    expect(models.main).toBe(OPUS_OLD);
    expect(models.chain).toEqual([`anthropic/${OPUS_OLD}`, `anthropic/${SONNET_OLD}`]);
    expect(aliases(models)).toEqual({ main: OPUS_OLD, opus: OPUS_OLD, sonnet: SONNET_OLD });
  });

  it("stays on the row that held it when the connection refused the new one", async () => {
    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });
    noteModelRefusedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });

    const models = await session();
    expect(models.main).toBe(OPUS_OLD);
    expect(aliases(models).opus).toBe(OPUS_OLD);
  });

  it("stays on the row that held it when the connection's router does not list the new one", async () => {
    await recordAccountModelList("anthropic", SIGN_IN, {
      models: [{ id: OPUS_OLD, name: OPUS_OLD } as never, { id: SONNET_OLD, name: SONNET_OLD } as never],
      fetchedAt: Date.now(),
    });

    const models = await session();
    expect(models.main).toBe(OPUS_OLD);
    expect(aliases(models)).toEqual({ main: OPUS_OLD, opus: OPUS_OLD, sonnet: SONNET_OLD });
  });

  it("starts on the new row, with the names, once an account served it", async () => {
    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });
    noteModelServedByAccount({ provider: "anthropic", modelId: SONNET_NEW, profileId: SIGN_IN });

    const models = await session();
    expect(models.main).toBe(OPUS_NEW);
    expect(aliases(models)).toEqual({ main: OPUS_NEW, opus: OPUS_NEW, sonnet: SONNET_NEW });
  });

  // A router's list is not about the account (CLIProxyAPI reads its project's public file, whatever the plan), so it
  // is not enough for a start: the account must have served the row (Arc lead, 22 Dec 2026).
  it("waits on a per-key router that lists the new row until the account served it", async () => {
    await recordAccountModelList("anthropic", SIGN_IN, {
      models: [OPUS_OLD, OPUS_NEW, SONNET_OLD, SONNET_NEW].map((id) => ({ id, name: id }) as never),
      fetchedAt: Date.now(),
    });
    const listedOnly = await session();
    expect(listedOnly.main).toBe(OPUS_OLD);
    expect(aliases(listedOnly)).toEqual({ main: OPUS_OLD, opus: OPUS_OLD, sonnet: SONNET_OLD });

    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });
    noteModelServedByAccount({ provider: "anthropic", modelId: SONNET_NEW, profileId: SIGN_IN });
    const served = await session();
    expect(served.main).toBe(OPUS_NEW);
    expect(aliases(served)).toEqual({ main: OPUS_NEW, opus: OPUS_NEW, sonnet: SONNET_NEW });
  });

  it("keeps the names on the held rows when the endpoint does not list the waiting row at all", async () => {
    const onlyOld = async () =>
      [OPUS_OLD, SONNET_OLD, "claude-haiku-5-5"].map((id) => ({ model: { provider: "anthropic", id } }));
    const models = await session({ listServed: onlyOld });
    expect(models.served.find((model) => model.id === OPUS_OLD)?.names).toMatchObject({
      claude: "opus",
      "claude-cli": "opus",
    });
    expect(models.served.find((model) => model.id === SONNET_OLD)?.names).toMatchObject({
      claude: "sonnet",
      "claude-cli": "sonnet",
    });
    expect(aliases(models)).toMatchObject({ opus: OPUS_OLD, sonnet: SONNET_OLD });
  });

  it("goes back to the held row after a restart until the new one serves again, when only a call said so", async () => {
    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });
    expect((await session()).main).toBe(OPUS_NEW);

    clearModelAccountRefusals(); // what a restart leaves: the notes are in memory
    expect((await session()).main).toBe(OPUS_OLD);
  });

  it("counts only an account of the harness's own list", async () => {
    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: "anthropic:someone-else" });

    expect((await session()).main).toBe(OPUS_OLD);
  });

  it("leaves a pin, and a profile that does not follow the catalogue, on the model they name", async () => {
    const pinned = { provider: "anthropic", id: OPUS_NEW };
    const pin = await session({ readCandidates: () => ({ ...builtIn(), pinned, models: [pinned] }) });
    expect(pin.main).toBe(OPUS_NEW);

    const written = await session({
      readCandidates: () => ({ ...builtIn(), followsCatalogue: undefined, builtIn: undefined, profile: "mine" }),
    });
    expect(written.main).toBe(OPUS_NEW);
  });

  // The names are Arc's, not the session's choice: a session pinned to a model, or one whose process restarts and
  // keeps its model but reads the served list afresh, still hands its subagents and background work `opus` and
  // `sonnet`, and those must not reach a row nobody is known to serve. `sonnet` goes back to its own tier, never to the
  // session's model.
  it("keeps the opus and sonnet names on the held rows for a pinned or written session too", async () => {
    const pinned = { provider: "anthropic", id: OPUS_OLD };
    const pin = await session({ readCandidates: () => ({ ...builtIn(), pinned, models: [pinned] }) });
    expect(aliases(pin)).toEqual({ main: OPUS_OLD, opus: OPUS_OLD, sonnet: SONNET_OLD });

    const written = await session({
      readCandidates: () => ({ ...builtIn(), followsCatalogue: undefined, builtIn: undefined, profile: "mine" }),
    });
    expect(aliases(written)).toEqual({ main: OPUS_NEW, opus: OPUS_OLD, sonnet: SONNET_OLD });
  });
});

describe("a pick on a session where a row waits", () => {
  it("sends a pick of the waiting row by its id, and the tier name to the held row", async () => {
    const models = await session();
    expect(pick(models, `anthropic/${OPUS_NEW}`)).toEqual({ asked: OPUS_NEW, sent: OPUS_NEW });
    expect(pick(models, `anthropic/${SONNET_NEW}`)).toEqual({ asked: SONNET_NEW, sent: SONNET_NEW });
    expect(pick(models, "opus").sent).toBe("opus");
    expect(aliases(models).opus).toBe(OPUS_OLD); // what Claude Code's `opus` reaches in this session
  });

  it("checks the id against what the harness lists, and says so when it does not list it", async () => {
    const models = await session();
    const sessionKey = "agent:coder:acp:pick-test";
    holdHarnessSessionKey({
      keyId: "k",
      sessionKey,
      harness: "claude",
      access: { token: "t", endpoints: {}, models } as never,
    });
    const modelIdFor = (ref: string) => harnessSessionModelId("claude", sessionKey, ref);
    const request = { ref: `anthropic/${OPUS_NEW}`, source: "pin" as const };

    expect(chooseHarnessModel({ harness: "claude", request, advertised: ["opus", OPUS_NEW], modelIdFor }).model).toBe(
      OPUS_NEW,
    );
    const refused = chooseHarnessModel({ harness: "claude", request, advertised: ["opus", "sonnet"], modelIdFor });
    expect(refused.model).toBeUndefined();
    expect(refused.notice).toBeTruthy();
  });

  it("gives a tier pin (`opus`) the held row while the row that took it waits", async () => {
    const models = await session({
      readCandidates: () => ({
        ...builtIn(),
        pinned: { provider: "anthropic", id: OPUS_NEW },
        pinnedName: "opus",
        models: [{ provider: "anthropic", id: OPUS_NEW }],
      }),
    });
    expect(models.main).toBe(OPUS_OLD);
  });

  it("starts a rule that picks by role on the held row while the recommended one waits", async () => {
    const models = await session({
      readCandidates: () => ({
        profile: "claude-code",
        builtIn: true as const,
        followsCatalogue: true as const,
        models: [{ provider: "anthropic", id: OPUS_NEW }],
        providers: ["anthropic"],
      }),
    });
    expect(models.main).toBe(OPUS_OLD);
  });
});

describe("evidence across the harness's accounts", () => {
  const other = { profileId: "anthropic:key", provider: "anthropic" } as never;

  it("needs every account a session could be placed on to have served the new row", async () => {
    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });
    expect((await session({ readList: () => [account, other] })).main).toBe(OPUS_OLD);

    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: "anthropic:key" });
    expect((await session({ readList: () => [account, other] })).main).toBe(OPUS_NEW);
  });

  it("does not count an account that needs the operator's yes", async () => {
    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });
    const waitingForYes = { profileId: "anthropic:key", provider: "anthropic", needsOk: true } as never;
    expect((await session({ readList: () => [account, waitingForYes] })).main).toBe(OPUS_NEW);
  });

  it("does not count an account used only when picked", async () => {
    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });
    const kept = { profileId: "anthropic:key", provider: "anthropic", onlyWhenPicked: true } as never;
    expect((await session({ readList: () => [account, kept] })).main).toBe(OPUS_NEW);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "keeps the account an entry names when the row that held the default stands in",
    async () => {
      const models = await session({
        readList: () => [account, other],
        readCandidates: () => ({
          ...builtIn(),
          models: [{ provider: "anthropic", id: OPUS_NEW, profileId: SIGN_IN }],
        }),
      });
      expect(models.main).toBe(OPUS_OLD);
      expect(models.entryAccounts).toEqual([{ model: `anthropic/${OPUS_OLD}`, profileId: SIGN_IN }]);
    },
  );

  it("waits on a router-synced account that lists the new row until it served it; a list without it is a no", async () => {
    const synced = (served: string[]) =>
      ({
        version: 1,
        profiles: {
          [SIGN_IN]: {
            type: "api_key",
            provider: "anthropic",
            key: "k",
            via: {
              adapter: "cliproxy",
              connectionProfileId: "router:main",
              prefix: "cp",
              ref: "acct-1",
              label: "Claude",
            },
            servedModels: served,
          },
        },
      }) as never;
    expect((await session({ store: synced([OPUS_OLD, OPUS_NEW, SONNET_OLD, SONNET_NEW]) })).main).toBe(OPUS_OLD);
    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });
    expect((await session({ store: synced([OPUS_OLD, OPUS_NEW, SONNET_OLD, SONNET_NEW]) })).main).toBe(OPUS_NEW);
    expect((await session({ store: synced([OPUS_OLD, SONNET_OLD]) })).main).toBe(OPUS_OLD);
  });

  it("lets a router's list of now win over an older served note, and counts no account that is gone", async () => {
    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });
    await recordAccountModelList("anthropic", SIGN_IN, {
      models: [OPUS_OLD, SONNET_OLD].map((id) => ({ id, name: id }) as never),
      fetchedAt: Date.now(),
    });
    expect((await session()).main).toBe(OPUS_OLD);

    resetAccountModelListsForTests();
    expect((await session({ store: { version: 1, profiles: {} } as never })).main).toBe(OPUS_OLD);
  });

  it("forgets that an account served the row once it answers that it does not have it", async () => {
    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });
    recordModelRefusedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN, kind: "not_found" });

    expect(isModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN })).toBe(false);
    // Chat's own routing is unchanged by a not-found: the account is still asked for a pick of the model.
    expect(isModelRefusedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN })).toBe(false);
    expect((await session()).main).toBe(OPUS_OLD);
  });
});

describe("the second review's cases", () => {
  const key = { profileId: "anthropic:key", provider: "anthropic" } as never;

  it("counts an account agents may not use, since a person's own chat can be placed on it", async () => {
    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: "anthropic:key" });
    const agentsOff = {
      ...(STORE as object),
      agentUse: { [SIGN_IN]: { allowed: false, by: "operator", at: "2026-12-22T00:00:00.000Z" } },
    } as never;
    expect((await session({ store: agentsOff, readList: () => [account, key] })).main).toBe(OPUS_OLD);
  });

  it("lets a not-found outweigh a router list that carries the row, until the account serves it again", async () => {
    await recordAccountModelList("anthropic", SIGN_IN, {
      models: [OPUS_OLD, OPUS_NEW, SONNET_OLD, SONNET_NEW].map((id) => ({ id, name: id }) as never),
      fetchedAt: Date.now(),
    });
    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });
    expect((await session()).main).toBe(OPUS_NEW);

    recordModelRefusedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN, kind: "not_found" });
    expect((await session()).main).toBe(OPUS_OLD);

    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });
    expect((await session()).main).toBe(OPUS_NEW);
  });

  it("lets a not-found outweigh a router-synced account's list", async () => {
    const synced = {
      version: 1,
      profiles: {
        [SIGN_IN]: {
          type: "api_key",
          provider: "anthropic",
          key: "k",
          via: {
            adapter: "cliproxy",
            connectionProfileId: "router:main",
            prefix: "cp",
            ref: "acct-1",
            label: "Claude",
          },
          servedModels: [OPUS_OLD, OPUS_NEW, SONNET_OLD, SONNET_NEW],
        },
      },
    } as never;
    recordModelRefusedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN, kind: "not_found" });
    expect((await session({ store: synced })).main).toBe(OPUS_OLD);
  });

  it("does not stand the held row in when the operator blocked it, for the built-in profile and a rule by role", async () => {
    rules.blocked.add(`anthropic/${OPUS_OLD}`);
    const withoutHeld = () => ({
      ...builtIn(),
      models: [OPUS_NEW, SONNET_NEW, SONNET_OLD].map((id) => ({ provider: "anthropic", id })),
    });
    expect((await session({ readCandidates: withoutHeld })).main).toBe(SONNET_OLD);

    const byRole = () => ({ ...builtIn(), models: [{ provider: "anthropic", id: OPUS_NEW }] });
    expect((await session({ readCandidates: byRole })).main).toBe(SONNET_OLD);
  });

  it("sends a bare-id pick, and a pick on a session opened before the catalogue moved, by the session's own names", async () => {
    const models = await session();
    expect(pick(models, OPUS_NEW)).toEqual({ asked: OPUS_NEW, sent: OPUS_NEW });

    // A session opened while 5.5 held `opus`: its served list says so, whatever the live catalogue calls 5.6 now.
    const opened = {
      ...models,
      served: models.served.map((model) => {
        const { waiting: _waiting, ...rest } = model;
        return model.id === OPUS_NEW ? { ...rest, names: {} } : rest;
      }),
    };
    expect(pick(opened, `anthropic/${OPUS_NEW}`)).toEqual({ asked: OPUS_NEW, sent: OPUS_NEW });
    expect(pick(opened, `anthropic/${OPUS_OLD}`).sent).toBe("opus");
  });
});

describe("what a router list is worth to each caller", () => {
  it("is yes for the offer to move a default, and not enough for a harness start", async () => {
    const { accountKnownToOfferModel } = await import("../../agents/providers/model-declined-by-accounts.js");
    await recordAccountModelList("anthropic", SIGN_IN, {
      models: [OPUS_OLD, OPUS_NEW].map((id) => ({ id, name: id }) as never),
      fetchedAt: Date.now(),
    });
    const ask = (listsCount: boolean) =>
      accountKnownToOfferModel({
        store: STORE,
        provider: "anthropic",
        modelId: OPUS_NEW,
        profileId: SIGN_IN,
        listsCount,
      });
    expect(ask(true)).toBe(true);
    expect(ask(false)).toBe(false);

    // A list that lacks the model is a no for both, whatever an older note says.
    noteModelServedByAccount({ provider: "anthropic", modelId: SONNET_NEW, profileId: SIGN_IN });
    const askSonnet = (listsCount: boolean) =>
      accountKnownToOfferModel({
        store: STORE,
        provider: "anthropic",
        modelId: SONNET_NEW,
        profileId: SIGN_IN,
        listsCount,
      });
    expect(askSonnet(true)).toBe(false);
    expect(askSonnet(false)).toBe(false);
  });
});

describe("the model a harness with no family of its own is made with", () => {
  const choose = async (served: string[]) =>
    await harnessArcDefaultModel({
      harness: "opencode",
      store: STORE,
      readProviders: () => [],
      readList: () => [account],
      listServed: async () => served.map((id) => ({ model: { provider: "anthropic", id } })),
    });

  it("is the row that held the default while no account is known to offer the new one", async () => {
    vi.spyOn(await import("./standing.js"), "readPoolStanding").mockReturnValue({ accounts: [SIGN_IN] } as never);
    expect(await choose([OPUS_OLD, OPUS_NEW, "claude-fable-5-1"])).toEqual({
      own: false,
      model: `anthropic/${OPUS_OLD}`,
    });

    noteModelServedByAccount({ provider: "anthropic", modelId: OPUS_NEW, profileId: SIGN_IN });
    expect(await choose([OPUS_OLD, OPUS_NEW, "claude-fable-5-1"])).toEqual({
      own: false,
      model: `anthropic/${OPUS_NEW}`,
    });
  });

  it("is never the dearest row just because the endpoint's ids sort it first", async () => {
    vi.spyOn(await import("./standing.js"), "readPoolStanding").mockReturnValue({ accounts: [SIGN_IN] } as never);
    // Neither the new default nor the row that held it is served: the most capable that costs no more stands in.
    expect(await choose(["claude-fable-5-1", SONNET_OLD, SONNET_NEW])).toEqual({
      own: false,
      model: `anthropic/${SONNET_OLD}`,
    });
  });
});

// A block whose names no row held (Fable 5.2's `fable`) takes nothing from any row, so there is nothing to wait for:
// the name is the row's from the start, and Claude Code's own `fable` runs it (review of #1958, P1).
describe("a harness session on a row that took a name no row held", () => {
  const FABLE_NEW = "claude-fable-5-2";
  const withFable = () => {
    catalogue.rows = applyDefaultFrom(
      [
        ...published,
        {
          id: FABLE_NEW,
          name: "Fable new",
          cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 16 },
          grades: { power: 10, speed: 3 },
          defaultFrom: { requires: "claude-code-fable-name", harnessNames: { claude: "fable", "claude-cli": "fable" } },
        },
      ] as never,
      () => true,
    ) as never;
  };
  const listedWithFable = async () => [...(await listed()), { model: { provider: "anthropic", id: FABLE_NEW } }];

  it("carries the name with no account known to offer it, and Claude Code's `fable` runs it", async () => {
    withFable();
    expect(catalogue.rows.find((row) => row.id === FABLE_NEW)?.defaultFromTaken).toBeUndefined();

    const models = await session({ listServed: listedWithFable });

    expect(models.served.find((model) => model.id === FABLE_NEW)?.names).toMatchObject({ "claude-cli": "fable" });
    expect(claudeCodeModelEnvironment(models).ANTHROPIC_DEFAULT_FABLE_MODEL?.replace(/^anthropic\//u, "")).toBe(
      FABLE_NEW,
    );
    expect(pick(models, `anthropic/${FABLE_NEW}`).sent).toBe("fable");
  });

  it("leaves Claude Code's `fable` to its own model when no served row is named so", async () => {
    const models = await session();

    expect(models.served.some((model) => Object.values(model.names).includes("fable"))).toBe(false);
    expect(claudeCodeModelEnvironment(models)).not.toHaveProperty("ANTHROPIC_DEFAULT_FABLE_MODEL");
  });
});
