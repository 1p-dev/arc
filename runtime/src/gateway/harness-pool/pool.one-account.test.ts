import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";

// A harness chat on a provider whose catalogue file allows no moving between accounts (Google Antigravity's) stays on
// the account it is on. The pool, the accounts' order and their standing are the real ones; the list, the placer and
// what is written to the session's row stand in.

const world = vi.hoisted(() => ({
  provider: "google-antigravity",
  listed: [] as string[],
  placed: undefined as string | undefined,
  onLimit: "fallover" as "fallover" | "wait",
  named: undefined as string[] | undefined,
  elsewhere: [] as string[],
  entries: [] as { model: string; profileId?: string }[],
  /** The accounts on which a request's model waits for the operator's yes. */
  waiting: [] as string[],
  cleared: vi.fn(),
}));

vi.mock("./list-store.js", () => ({
  readHarnessPoolRecord: () => undefined,
  readHarnessPoolRecordStrict: () => ({ status: "absent" as const }),
  readHarnessPoolList: () =>
    world.listed.map((profileId) => ({
      profileId,
      provider: world.provider,
      phrase: "in_your_plan",
      canBill: false,
      family: true,
    })),
  pluginFamilyReader: () => () => [],
}));
vi.mock("./model-yes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-yes.js")>()),
  accountsWaitingForModelYes: (_store: unknown, ids: readonly string[]) =>
    ids.filter((id) => world.waiting.includes(id)),
}));
vi.mock("./effective-pool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./effective-pool.js")>();
  return {
    ...real,
    // An account whose yes to bill was given for another harness than the chat's.
    listedAccountsWithNoPool: (params: Parameters<typeof real.listedAccountsWithNoPool>[0]) =>
      real
        .listedAccountsWithNoPool(params)
        .map((account) =>
          world.elsewhere.includes(account.profileId)
            ? { ...account, canBill: true, needsOk: true as const, yesElsewhere: true as const }
            : account,
        ),
  };
});
vi.mock("./limit-option.js", () => ({ readHarnessOnLimit: () => world.onLimit }));
vi.mock("./place.js", () => ({
  placeHarnessAccount: ({ listed }: { listed: readonly string[] }) =>
    world.placed && listed.includes(world.placed) ? world.placed : undefined,
}));
vi.mock("./session-serving.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-serving.js")>()),
  pinnedAccountsOfKey: () => world.named,
  entriesOfKey: () => world.entries,
}));
vi.mock("./session-pin.js", () => ({ recordSessionAccount: vi.fn(), clearSessionAccount: world.cleared }));
vi.mock("./waiting.js", () => ({ recordSessionWaiting: vi.fn(), clearSessionWaiting: vi.fn() }));
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

const { openHarnessPool } = await import("./pool.js");
const { onlyAccountLimit, onlyAccountStop } = await import("./one-account.js");
const { forgetStickyAccountsForTests } = await import("./sticky.js");

const ONE = "google-antigravity:one";
const TWO = "google-antigravity:two";
const CALLER = { keyId: "ak_1", sessionKey: "agent:coder:acp:one", harness: "claude" };
const RESET = Date.now() + 3 * 60 * 60_000;

function store(params: { resting?: string[]; off?: string[] } = {}): AuthProfileStore {
  const on = { allowed: true, by: "operator" as const, at: "2026-12-20T10:00:00.000Z" };
  const ids = [ONE, TWO, "anthropic:one", "anthropic:two"];
  return {
    version: 1,
    profiles: Object.fromEntries(
      ids.map((id) => [id, { type: "api_key" as const, provider: id.slice(0, id.indexOf(":")), key: "k" }]), // secret-scan-ok: test fixture
    ),
    arcUse: Object.fromEntries(ids.map((id) => [id, { ...on, allowed: !params.off?.includes(id) }])),
    usageStats: Object.fromEntries(
      (params.resting ?? []).map((id) => [id, { usageCooldownUntil: RESET, usageCooldownReason: "5h-limit" }]),
    ),
  } as AuthProfileStore;
}

function open(
  params: {
    accounts?: Record<string, string>;
    resting?: string[];
    off?: string[];
    picked?: string;
    conversation?: string;
    modelId?: string;
  } = {},
) {
  const { provider } = world;
  return openHarnessPool({
    apiKeyId: CALLER.keyId,
    provider,
    ...(params.modelId ? { modelId: params.modelId } : {}),
    caller: {
      ...CALLER,
      ...(params.accounts ? { accounts: params.accounts } : {}),
      ...(params.picked ? { picked: { provider, profileId: params.picked } } : {}),
    },
    ...(params.conversation
      ? { request: { headers: { "x-claude-code-session-id": params.conversation }, body: {} } }
      : {}),
    store: () => store(params),
    personsOwnChat: true,
    turnContext: { unattended: false, outside: false },
  });
}

beforeEach(() => {
  forgetStickyAccountsForTests();
  world.provider = "google-antigravity";
  world.listed = [ONE, TWO];
  world.placed = undefined;
  world.onLimit = "fallover";
  world.named = undefined;
  world.elsewhere = [];
  world.entries = [];
  world.waiting = [];
  world.cleared.mockClear();
});
afterEach(() => forgetStickyAccountsForTests());

describe("a harness chat on a provider that allows no moving between accounts", () => {
  it.each(["fallover", "wait"] as const)("waits for its own account at a limit, with the option %s", (onLimit) => {
    world.onLimit = onLimit;
    const pool = open({ accounts: { "google-antigravity": ONE }, resting: [ONE] });

    expect(pool.walkOptions.listed).toEqual([ONE]);
    expect(pool.limitAtEnd("none", true)).toMatchObject({ limit: { until: RESET } });
  });

  it("offers a chat nothing has served yet the whole list, and from then on the account that served it alone", async () => {
    world.placed = TWO;
    const first = open();
    expect(first.walkOptions).toMatchObject({ listed: [ONE, TWO], preferredProfile: TWO });
    expect(first.onlyAccount).toBeUndefined();
    await first.served(ONE);

    const next = open({ resting: [ONE] });
    expect(next.walkOptions).toMatchObject({ listed: [ONE], preferredProfile: ONE });
    expect(next.onlyAccount).toBe(ONE);
  });

  it("binds nobody to an account that refused the chat's first request", () => {
    world.placed = TWO;
    open().accountRefused(TWO);

    world.placed = ONE;
    expect(open().walkOptions).toMatchObject({ listed: [ONE, TWO], preferredProfile: ONE });
  });

  it("stays on an account that met its limit on the chat's first request, and ends that request there", () => {
    world.placed = TWO;
    const rest = { until: RESET, reason: "5h-limit" };
    expect(open().limitMet(TWO, rest)).toMatchObject({ answer: { until: RESET, scope: "account" } });

    world.placed = ONE;
    const next = open({ resting: [TWO] });
    expect(next.walkOptions.listed).toEqual([TWO]);
    expect(next.onlyAccount).toBe(TWO);
    expect(open({ picked: ONE, resting: [TWO] }).walkOptions.listed).toEqual([ONE]);
  });

  it("stays on it after a limit that rests nothing, with the provider's own refusal as the answer", () => {
    world.placed = TWO;
    expect(open().limitMet(TWO, undefined)).toEqual({});

    expect(open().walkOptions.listed).toEqual([TWO]);
  });

  it("binds nobody to an account whose router has no sign-in for the model that was served", () => {
    world.placed = TWO;
    const until = Date.now() + 60_000;
    const pool = open();
    pool.store!.usageStats = { [TWO]: { modelCooldowns: { "gemini-4-pro": { until, reason: "auth_unavailable" } } } };
    expect(pool.limitMet(TWO, { until, modelId: "gemini-4-pro" })).toBeUndefined();

    expect(open().walkOptions.listed).toEqual([ONE, TWO]);
  });

  it("binds nobody to an account its router rests after an overload", () => {
    world.placed = TWO;
    expect(open().limitMet(TWO, undefined, "paused")).toBeUndefined();

    expect(open().walkOptions.listed).toEqual([ONE, TWO]);
  });

  it("holds every conversation of the harness to it, and asks one account for first requests in flight together", async () => {
    const [first, second] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    world.placed = ONE;
    const one = open({ conversation: first });
    world.placed = TWO;
    const two = open({ conversation: second });
    expect(two.walkOptions.preferredProfile).toBe(ONE);

    await one.served(ONE);
    // Served a moment later on another account: the chat stays on the one that served it first.
    await two.served(TWO);
    expect(open({ conversation: second, resting: [ONE] }).walkOptions.listed).toEqual([ONE]);
  });

  it("is on the account that served its first answer, also when that model waits for a yes on the one asked first", async () => {
    world.placed = ONE;
    open();

    world.waiting = [ONE];
    const waits = open({ modelId: "gemini-4-pro" });
    expect(waits.walkOptions.listed).toEqual([TWO]);
    await waits.served(TWO);

    world.waiting = [];
    const next = open();
    expect(next.onlyAccount).toBe(TWO);
    expect(next.walkOptions.listed).toEqual([TWO]);
  });

  it("keeps the account after it refused a request for something other than a limit", () => {
    const pool = open({ accounts: { "google-antigravity": ONE } });
    pool.accountRefused(ONE);

    expect(world.cleared).not.toHaveBeenCalled();
    expect(open({ accounts: { "google-antigravity": ONE } }).walkOptions.listed).toEqual([ONE]);
  });

  it.each([
    { what: "left the pool", listed: [TWO], off: [] },
    { what: "is turned off in Arc", listed: [ONE, TWO], off: [ONE] },
  ])("offers no other account when its own $what", ({ listed, off }) => {
    world.listed = listed;
    world.placed = TWO;

    expect(open({ accounts: { "google-antigravity": ONE }, off }).walkOptions.listed).toEqual([]);
    expect(world.cleared).not.toHaveBeenCalled();
  });

  it("goes to the account a person picks, and stays there at its limit", () => {
    const pool = open({ accounts: { "google-antigravity": ONE }, picked: TWO, resting: [TWO] });

    expect(pool.walkOptions.listed).toEqual([TWO]);
  });

  it("goes to the account the session's models name, whatever its row recorded, and stays there at its limit", () => {
    world.named = [TWO];
    world.placed = TWO;
    const accounts = { "google-antigravity": ONE };

    expect(open({ accounts }).walkOptions).toMatchObject({ listed: [TWO], preferredProfile: TWO });
    expect(open({ accounts, resting: [TWO] }).walkOptions.listed).toEqual([TWO]);
  });

  it.each(["fallover", "wait"] as const)(
    "goes to the account its routing entry names, whatever its row recorded, and stays there at its limit: %s",
    (onLimit) => {
      world.onLimit = onLimit;
      const model = "google-antigravity/gemini-4-pro";
      world.entries = [
        { model, profileId: TWO },
        { model, profileId: ONE },
      ];
      const accounts = { "google-antigravity": ONE };

      expect(open({ accounts }).walkOptions).toMatchObject({ listed: [TWO], preferredProfile: TWO, holdTo: TWO });
      const atLimit = open({ accounts, resting: [TWO] });
      expect(atLimit.walkOptions.listed).toEqual([TWO]);
      expect(atLimit.limitAtEnd("none", true)).toMatchObject({ limit: { until: RESET } });
    },
  );

  it("goes to the account a person picks ahead of the one its routing entry names", () => {
    world.entries = [{ model: "google-antigravity/gemini-4-pro", profileId: ONE }];

    expect(open({ picked: TWO }).walkOptions.listed).toEqual([TWO]);
  });

  it("stops, with no other account to take over, when its own no longer pays", () => {
    world.elsewhere = [ONE];

    expect(() => open({ accounts: { "google-antigravity": ONE } })).toThrow(
      "No other account in this chat's list can take over",
    );
  });

  it("may go on to the account the session's models name when the one it was on no longer pays", () => {
    world.elsewhere = [ONE];
    world.named = [TWO];

    // No turn runs here that could say who pays now, so the chat is asked for a message first.
    expect(() => open({ accounts: { "google-antigravity": ONE } })).toThrow(
      "Send a message here to go on with another account",
    );
  });

  it("goes to the account its routing entry names when the one it was on no longer pays", () => {
    world.elsewhere = [ONE];
    world.entries = [{ model: "google-antigravity/gemini-4-pro", profileId: TWO }];

    expect(open({ accounts: { "google-antigravity": ONE } }).walkOptions.listed).toEqual([TWO]);
  });

  it("reads its account's limit for every model and for one, the later reset of the two", () => {
    const now = Date.now();
    const accounts = { "google-antigravity": ONE };
    const limit = (until: number | undefined, resting: string[], modelId = "gemini-4-pro") => {
      const pool = open({ accounts, resting });
      if (until) {
        pool.store!.usageStats![ONE] = {
          ...pool.store!.usageStats![ONE],
          modelCooldowns: { "gemini-4-pro": { until, reason: "weekly-limit" } },
        };
      }
      return onlyAccountLimit({ pool, provider: "google-antigravity", modelId, now });
    };

    expect(limit(undefined, [])).toBeUndefined();
    expect(limit(undefined, [ONE])).toMatchObject({ scope: "account", until: RESET });
    expect(limit(now + 60_000, [])).toMatchObject({ until: now + 60_000, reason: "weekly-limit" });
    expect(limit(now + 60_000, [], "gemini-4-flash")).toBeUndefined();
    expect(limit(RESET + 60_000, [ONE])).toMatchObject({ until: RESET + 60_000 });
  });

  it("offers to name another account only where the harness takes one", () => {
    expect(onlyAccountStop("google-antigravity", "claude")).toContain("/model <provider/model>@<account>");
    expect(onlyAccountStop("google-antigravity", "codex")).not.toContain("@<account>");
  });

  it("leaves every other provider's chat its whole list", () => {
    world.provider = "anthropic";
    world.listed = ["anthropic:one", "anthropic:two"];
    const pool = open({ accounts: { anthropic: "anthropic:one" }, resting: ["anthropic:one"] });
    expect(pool.limitMet("anthropic:one", { until: RESET, reason: "5h-limit" })).toBeUndefined();

    expect(pool.walkOptions.listed).toEqual(["anthropic:one", "anthropic:two"]);
    pool.accountRefused("anthropic:one");
    expect(world.cleared).toHaveBeenCalledOnce();
  });
});
