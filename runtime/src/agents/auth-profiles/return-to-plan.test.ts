import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { setChatFastMode } from "../../config/sessions/fast-mode-account.js";
import type { SessionAccountMove, SessionEntry } from "../../config/sessions/types.js";
import { resolveRunFastMode } from "../pi-embedded-runner/run/chat-fast-mode.js";
import { clearRestingAccountsForTests, noteAccountResting } from "./account-rest.js";
import { settleSessionAccountForTurn } from "./place-moving-session.js";
import type { SessionPlacementDeps } from "./place-session-account.js";
import { RecentPlacements } from "./placement-recent.js";
import { PLAN_TRY_INTERVAL_MS, setPlanTryDepsForTests } from "./plan-try.js";
import type { AuthProfileStore } from "./types.js";

// This copy does not carry the sign-in add-on a plan account of this provider needs: answer as an install with it.
vi.mock("../../canon/provider-extension-installed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../canon/provider-extension-installed.js")>()),
  isProviderExtensionInstalled: () => true,
  providerExtensionInstalledState: () => "installed" as const,
}));

// Off for every other case: the provider then allows moves between its accounts, as its real catalogue file does.
const oneAccountProvider = vi.hoisted(() => ({ id: undefined as string | undefined }));

vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) => {
      const account = actual.curatedProviderAccount(provider);
      return provider === oneAccountProvider.id ? { ...account, noAccountRotation: true as const } : account;
    },
  };
});

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const MODEL = "claude-opus-5-5";
const PLAN = "anthropic:plan";
const OTHER_PLAN = "anthropic:other-plan";
const KEY = "anthropic:key";
const OTHER_KEY = "anthropic:other-key";

const signIn = {
  type: "oauth",
  provider: "anthropic",
  access: "a",
  refresh: "r",
  expires: NOW + 100 * HOUR,
};
const apiKey = { type: "api_key", provider: "anthropic", key: "k" }; // secret-scan-ok -- a test fixture

function store(over: Partial<AuthProfileStore> = {}): AuthProfileStore {
  const ids = [PLAN, OTHER_PLAN, KEY, OTHER_KEY];
  return {
    version: 1,
    profiles: { [PLAN]: signIn, [OTHER_PLAN]: signIn, [KEY]: apiKey, [OTHER_KEY]: apiKey },
    order: { anthropic: ids },
    accountPlace: Object.fromEntries(ids.map((id) => [id, "routable"])),
    ...over,
  } as AuthProfileStore;
}

function deps(used: Record<string, number> = {}, resetAt?: number): SessionPlacementDeps {
  const reset = resetAt === undefined ? {} : { resetAt };
  return {
    usageOf: (id) => ({
      windows: [{ label: "5h", usedPercent: used[id] ?? 0, accountWide: true, ...reset }],
      fresh: true,
    }),
    profileOf: () => ({ weight: 1, windows: ["5h"] }),
    recent: new RecentPlacements(),
    requestRead: () => {},
  };
}

function movedTo(to: string, move: Partial<SessionAccountMove> = {}): SessionEntry {
  return {
    sessionId: "s",
    updatedAt: 1,
    authProfileOverride: to,
    authProfileOverrideSource: "auto",
    authProfileMove: { from: PLAN, to, at: NOW - HOUR, cause: "unavailable", ...move },
  };
}

/** The next turn starts, with the chat's cache still warm. */
function nextTurn(
  entry: SessionEntry,
  over: {
    store?: AuthProfileStore;
    used?: Record<string, number>;
    cfg?: PlayerOneConfig;
    namedByRoute?: string;
    now?: number;
    resetAt?: number;
  } = {},
) {
  settleSessionAccountForTurn({
    entry,
    ...(over.cfg ? { cfg: over.cfg } : {}),
    store: over.store ?? store(),
    provider: "anthropic",
    modelId: MODEL,
    startsTurn: true,
    ...(over.namedByRoute ? { namedByRoute: over.namedByRoute } : {}),
    now: over.now ?? NOW,
    deps: deps(over.used, over.resetAt),
  });
  return entry.authProfileOverride;
}

const FILL = { auth: { placement: { strategy: "fill" } } } as PlayerOneConfig;
const MIN = 60_000;
const limitedUntil = (id: string, until: number, reason = "5h-limit"): Partial<AuthProfileStore> => ({
  usageStats: { [id]: { usageCooldownUntil: until, usageCooldownReason: reason } },
});

describe("only a stand-in Arc chose is left", () => {
  it("stays on a key the pool's fill order puts first, though the chat was on the plan behind it", () => {
    const keyFirst = store({ order: { anthropic: [KEY, PLAN] } });
    expect(nextTurn(movedTo(KEY), { store: keyFirst, cfg: FILL })).toBe(KEY);
    expect(nextTurn(movedTo(KEY), { cfg: FILL })).toBe(PLAN);
  });

  it("stays on the account a default or a rule names", () => {
    expect(nextTurn(movedTo(KEY), { namedByRoute: KEY })).toBe(KEY);
    const keyFirst = store({ order: { anthropic: [KEY, PLAN] } });
    expect(nextTurn(movedTo(KEY), { store: keyFirst, cfg: FILL, namedByRoute: PLAN })).toBe(PLAN);
  });
});

describe("where the provider allows no move between accounts", () => {
  afterEach(() => {
    oneAccountProvider.id = undefined;
  });

  it("stays on the key, though the plan it left can serve again", () => {
    expect(nextTurn(movedTo(KEY))).toBe(PLAN);
    oneAccountProvider.id = "anthropic";
    expect(nextTurn(movedTo(KEY))).toBe(KEY);
  });
});

describe("a chat that steps out again after it went back to its plan", () => {
  const RESET = NOW + 3 * HOUR;
  const onlyTwo = store({ order: { anthropic: [PLAN, KEY] } });
  /** On the plan again after one stay on the key; then the plan can't serve, as `out` says. */
  const steppedOutAgain = (out: Partial<AuthProfileStore>, resetAt?: number) => {
    const row = movedTo(KEY, { plans: { [PLAN]: { left: 1, at: NOW - HOUR } } });
    expect(nextTurn(row)).toBe(PLAN);
    const planOut = store({ order: { anthropic: [PLAN, KEY] }, ...out });
    expect(nextTurn(row, { store: planOut, ...(resetAt === undefined ? {} : { resetAt }) })).toBe(KEY);
    return row;
  };

  it("goes back only once the limit its provider stated has reset", () => {
    const row = steppedOutAgain(limitedUntil(PLAN, RESET));
    expect(row.authProfileMove).toMatchObject({ plans: { [PLAN]: { left: 2, at: NOW, resetsAt: RESET } } });
    // The plan could serve again, but its limit has not reset.
    expect(nextTurn(row, { store: onlyTwo, now: RESET - MIN })).toBe(KEY);
    expect(nextTurn(row, { store: onlyTwo, now: RESET })).toBe(PLAN);
  });

  it("waits after a failure that is no limit for the plan's next window, not for the end of the rest", () => {
    const row = steppedOutAgain({ usageStats: { [PLAN]: { cooldownUntil: NOW + MIN } } }, RESET);
    expect(row.authProfileMove).toMatchObject({ plans: { [PLAN]: { left: 2, resetsAt: RESET } } });
    expect(nextTurn(row, { store: onlyTwo, now: NOW + 2 * MIN })).toBe(KEY);
    expect(nextTurn(row, { store: onlyTwo, now: RESET })).toBe(PLAN);
  });

  it("still has its one way back when its first move was from a key onto a plan", () => {
    const row = movedTo(KEY);
    delete row.authProfileMove;
    const order = { anthropic: [PLAN, KEY] };
    expect(nextTurn(row, { store: store({ order, ...limitedUntil(KEY, NOW + HOUR) }) })).toBe(PLAN);
    expect(row.authProfileMove).toEqual({ from: KEY, to: PLAN, at: NOW, cause: "limit" });
    expect(nextTurn(row, { store: store({ order, ...limitedUntil(PLAN, RESET) }) })).toBe(KEY);
    expect(nextTurn(row, { store: onlyTwo, now: NOW + MIN })).toBe(PLAN);
  });

  it("has used up its free way back when it started on the key", () => {
    const row: SessionEntry = { sessionId: "s", updatedAt: 1 };
    const order = { anthropic: [PLAN, KEY] };
    const planOut = store({ order, ...limitedUntil(PLAN, RESET) });
    expect(nextTurn(row, { store: planOut })).toBe(KEY);
    expect(nextTurn(row, { store: onlyTwo })).toBe(PLAN);
    expect(nextTurn(row, { store: planOut })).toBe(KEY);
    expect(nextTurn(row, { store: onlyTwo, now: NOW + MIN })).toBe(KEY);
  });

  it("still moves from one plan to another that has yet to reset, never onto a key for want of it", () => {
    const row = movedTo(PLAN, { from: KEY, plans: { [OTHER_PLAN]: { left: 2, at: NOW, resetsAt: RESET } } });
    settleSessionAccountForTurn({
      entry: row,
      store: store(),
      provider: "anthropic",
      modelId: MODEL,
      coldMove: { cacheColdAt: NOW - MIN },
      now: NOW,
      deps: deps({ [PLAN]: 98, [OTHER_PLAN]: 10, [KEY]: 50, [OTHER_KEY]: 50 }),
    });
    expect(row.authProfileOverride).toBe(OTHER_PLAN);
  });

  it("goes to another plan with room at once, not to the one it left twice", () => {
    const row = movedTo(KEY, { plans: { [PLAN]: { left: 2, at: NOW, resetsAt: RESET } } });
    expect(nextTurn(row)).toBe(OTHER_PLAN);
  });

  it("asks a plan with no known reset every five hours, once for all chats, and goes there once it answers", async () => {
    const ask = vi.fn(async (_params: object) => false);
    setPlanTryDepsForTests({ ask });
    try {
      const plans = { [PLAN]: { left: 2, at: NOW } };
      const [row, other] = [movedTo(KEY, { plans }), movedTo(KEY, { plans })];
      const turn = async (entry: SessionEntry, now: number) => {
        const account = nextTurn(entry, { store: onlyTwo, cfg: {}, now });
        await Promise.resolve();
        await Promise.resolve();
        return account;
      };
      expect(await turn(row, NOW + PLAN_TRY_INTERVAL_MS - 1)).toBe(KEY);
      expect(ask).not.toHaveBeenCalled();
      const first = NOW + PLAN_TRY_INTERVAL_MS;
      expect(await turn(row, first)).toBe(KEY);
      expect(await turn(other, first + 1)).toBe(KEY);
      // The account and the model alone: nothing of the chat.
      expect(ask.mock.calls).toEqual([[{ cfg: {}, provider: "anthropic", modelId: MODEL, profileId: PLAN }]]);
      ask.mockResolvedValue(true);
      const second = first + PLAN_TRY_INTERVAL_MS;
      expect(await turn(row, second)).toBe(KEY);
      expect(await turn(row, second + 24 * HOUR)).toBe(PLAN);
      expect(ask).toHaveBeenCalledTimes(2);
    } finally {
      setPlanTryDepsForTests(undefined);
    }
  });
});

describe("a chat that starts on an account that bills per use", () => {
  afterEach(() => clearRestingAccountsForTests());

  const limited = (...ids: string[]): Partial<AuthProfileStore> => ({
    usageStats: Object.fromEntries(ids.map((id) => [id, { usageCooldownUntil: NOW + HOUR }])),
  });
  const starts = (over: Partial<AuthProfileStore>, cfg?: PlayerOneConfig, used?: Record<string, number>) => {
    const row: SessionEntry = { sessionId: "s", updatedAt: 1 };
    settleSessionAccountForTurn({
      entry: row,
      ...(cfg ? { cfg } : {}),
      store: store(over),
      provider: "anthropic",
      modelId: MODEL,
      startsTurn: true,
      now: NOW,
      deps: deps(used),
    });
    return row;
  };

  it.each([
    ["spread", undefined],
    ["fill", FILL],
  ])("goes to the plan that could not serve then, once it can (%s)", (_name, cfg) => {
    const row = starts(limited(PLAN, OTHER_PLAN), cfg);
    expect(row.authProfileOverride).toBe(KEY);
    expect(row.authProfileMove).toEqual({
      from: PLAN,
      to: KEY,
      at: NOW,
      cause: "started_in_place",
      leftBefore: [OTHER_PLAN],
      plans: { [PLAN]: { left: 1, at: NOW }, [OTHER_PLAN]: { left: 1, at: NOW } },
    });
    expect(nextTurn(row, { store: store(limited(PLAN, OTHER_PLAN)) })).toBe(KEY);
    expect(nextTurn(row, { store: store(limited(PLAN)) })).toBe(OTHER_PLAN);
  });

  it("does so after a short overload too", () => {
    for (const id of [PLAN, OTHER_PLAN]) {
      noteAccountResting({ profileId: id, modelId: MODEL, until: NOW + 60_000, now: NOW });
    }
    const row = starts({}, FILL);
    expect(row.authProfileOverride).toBe(KEY);
    clearRestingAccountsForTests();
    expect(nextTurn(row)).toBe(PLAN);
  });

  it("stays on a key the operator put first, whatever the plan behind it does", () => {
    const row = starts({ order: { anthropic: [KEY, PLAN] }, ...limited(PLAN) }, FILL);
    expect(row.authProfileOverride).toBe(KEY);
    expect(row.authProfileMove).toBeUndefined();
    expect(nextTurn(row)).toBe(KEY);
  });

  it("notes nothing where the pool spreads and the key won over a plan that had room", () => {
    const row = starts(limited(PLAN), undefined, { [OTHER_PLAN]: 50 });
    expect(row.authProfileOverride).toBe(KEY);
    expect(row.authProfileMove).toBeUndefined();
  });

  it("notes nothing when it starts on a plan", () => {
    const row = starts(limited(PLAN), FILL);
    expect(row.authProfileOverride).toBe(OTHER_PLAN);
    expect(row.authProfileMove).toBeUndefined();
  });
});

describe("a chat that fell over to another account", () => {
  afterEach(() => clearRestingAccountsForTests());

  it("goes back to its plan when the account it is on bills per use, after an overload or a limit", () => {
    for (const cause of ["unavailable", "limit", "compaction"] as const) {
      const row = movedTo(KEY, { cause });
      expect(nextTurn(row)).toBe(PLAN);
      expect(row.authProfileMove).toEqual({ from: KEY, to: PLAN, at: NOW, cause: "back_to_plan" });
    }
  });

  it("stays on another plan, and on a key when its own account was a key too", () => {
    expect(nextTurn(movedTo(OTHER_PLAN))).toBe(OTHER_PLAN);
    expect(nextTurn(movedTo(OTHER_KEY, { from: KEY }))).toBe(OTHER_KEY);
  });

  it("goes to another plan of the pool that can serve first", () => {
    const planOut = store(limitedUntil(PLAN, NOW + HOUR));
    expect(nextTurn(movedTo(KEY), { store: planOut, cfg: FILL })).toBe(OTHER_PLAN);
    expect(nextTurn(movedTo(KEY), { store: planOut })).toBe(OTHER_PLAN);
  });

  it("finds its plan again after a second move from one key to another", () => {
    expect(nextTurn(movedTo(OTHER_KEY, { from: KEY, leftBefore: [PLAN] }))).toBe(PLAN);
  });

  it("waits until the plan can serve: at its limit, used up or resting it does not go back", () => {
    const order = { anthropic: [PLAN, KEY] };
    const limited = store({ order, usageStats: { [PLAN]: { usageCooldownUntil: NOW + HOUR } } });
    expect(nextTurn(movedTo(KEY), { store: limited })).toBe(KEY);
    expect(nextTurn(movedTo(KEY), { store: store({ order }), used: { [PLAN]: 100 } })).toBe(KEY);
    noteAccountResting({ profileId: PLAN, modelId: MODEL, until: NOW + 60_000, now: NOW });
    expect(nextTurn(movedTo(KEY), { store: store({ order }) })).toBe(KEY);
  });

  it("leaves an account a person picked, and one the chat was moved off since", () => {
    expect(nextTurn({ ...movedTo(KEY), authProfileOverrideSource: "user" })).toBe(KEY);
    expect(nextTurn({ ...movedTo(OTHER_KEY), authProfileOverride: KEY })).toBe(KEY);
  });

  it("never goes from one account that bills to another", () => {
    const order = { anthropic: [PLAN, KEY, OTHER_KEY] };
    const planOut = store({ order, ...limitedUntil(PLAN, NOW + HOUR) });
    expect(nextTurn(movedTo(OTHER_KEY, { from: KEY, leftBefore: [PLAN] }), { store: planOut })).toBe(OTHER_KEY);
  });

  it("does not go back while a run is active", () => {
    const row = movedTo(KEY);
    settleSessionAccountForTurn({
      entry: row,
      store: store(),
      provider: "anthropic",
      modelId: MODEL,
      now: NOW,
      deps: deps(),
    });
    expect(row.authProfileOverride).toBe(KEY);
  });
});

describe("fast mode in a chat that leaves its plan and goes back", () => {
  const FAST_ON = { fastMode: true, fastModeCostShown: true as const };
  const RESET = NOW + 3 * HOUR;
  const order = { anthropic: [PLAN, KEY] };
  const canServe = store({ order });
  const planOut = store({ order, ...limitedUntil(PLAN, RESET) });
  const onPlan = (): SessionEntry => ({
    sessionId: "s",
    updatedAt: 1,
    authProfileOverride: PLAN,
    authProfileOverrideSource: "auto",
  });
  /** What the next request asks for on the account the chat is on. */
  const asks = (row: SessionEntry) =>
    resolveRunFastMode({
      chatFastMode: true,
      row,
      onHandedModel: true,
      handedAccount: row.authProfileOverride,
      startedOn: row.authProfileOverride,
      account: row.authProfileOverride,
      kindOf: (id) => (id === PLAN || id === OTHER_PLAN ? "subscription" : "api"),
    });

  it("turned on where it bills per use, it doesn't keep the chat there, and counts on the plan and on that account", () => {
    const row = onPlan();
    expect(nextTurn(row, { store: planOut })).toBe(KEY);
    setChatFastMode(row, true, NOW + 1);
    expect(asks(row)).toBe(true);
    expect(nextTurn(row, { store: planOut, now: NOW + 2 })).toBe(KEY);
    expect(nextTurn(row, { store: canServe, now: RESET })).toBe(PLAN);
    expect(asks(row)).toBe(true);
    const outAgain = store({ order, ...limitedUntil(PLAN, RESET + 3 * HOUR) });
    expect(nextTurn(row, { store: outAgain, now: RESET + 1 })).toBe(KEY);
    expect(asks(row)).toBe(true);
    // How often the chat left the plan is still counted: it goes back only once the limit has reset.
    expect(row.authProfileMove?.plans?.[PLAN]?.left).toBe(2);
    expect(nextTurn(row, { store: canServe, now: RESET + 2 })).toBe(KEY);
    expect(nextTurn(row, { store: canServe, now: RESET + 3 * HOUR })).toBe(PLAN);
  });

  it("turned on on the plan, it is left out where it bills per use, and counts again on the plan", () => {
    const row = onPlan();
    setChatFastMode(row, true, NOW - 1);
    expect(asks(row)).toBe(true);
    expect(nextTurn(row, { store: planOut })).toBe(KEY);
    expect(asks(row)).toBeUndefined();
    expect(nextTurn(row, { store: canServe, now: RESET })).toBe(PLAN);
    expect(asks(row)).toBe(true);
  });

  it.each([
    ["was on before the chat's row kept its accounts", (row: SessionEntry) => Object.assign(row, FAST_ON)],
    ["came with a message", (row: SessionEntry) => setChatFastMode(row, true, 0)],
    ["was turned on on the plan and waited", (row: SessionEntry) => setChatFastMode(row, true, NOW - 1)],
  ])("is left out where it bills per use after the chat came back once, when it %s", (_name, turnOn) => {
    const row = onPlan();
    expect(nextTurn(row, { store: planOut })).toBe(KEY);
    expect(nextTurn(row, { store: canServe, now: RESET })).toBe(PLAN);
    turnOn(row);
    expect(asks(row)).toBe(true);
    const outAgain = store({ order, ...limitedUntil(PLAN, RESET + 3 * HOUR) });
    expect(nextTurn(row, { store: outAgain, now: RESET + 1 })).toBe(KEY);
    expect(asks(row)).toBeUndefined();
  });

  it("takes the chat back to its plan with the same record of moves, on or off", () => {
    const [off, on] = [onPlan(), onPlan()];
    for (const row of [off, on]) {
      expect(nextTurn(row, { store: planOut })).toBe(KEY);
    }
    setChatFastMode(on, true, NOW + 1);
    for (const row of [off, on]) {
      expect(nextTurn(row, { store: canServe, now: RESET })).toBe(PLAN);
    }
    expect(on.authProfileMove).toEqual(off.authProfileMove);
  });
});
