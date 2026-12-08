import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { turnUseContext } from "../../sessions/turn-use-context.js";

// A harness's pool and the "Unattended work" and "Other people's use" switches (Use in Arc, T-1206): for an unattended
// turn (a scheduled job's mark) the pool drops the accounts switched off for unattended work; for a turn from outside,
// those switched off for other people's use; a person's own chat keeps both. The turn is the one its delivering door
// held (`harness-turn-origin.ts`). With no turn held, the key's caller says (Plan Owner, 6 Dec 19:12): a session Arc
// started is inside only when its row records the operator's origin (none is outside), the operator's own harness key (`mcp.owner`) is inside,
// and any other key is from outside.

const world = vi.hoisted(() => ({
  listed: [] as string[],
  sessionOrigin: undefined as string | undefined,
  keyScopes: undefined as string[] | undefined,
}));

vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  readSessionOrigin: () => world.sessionOrigin,
}));
vi.mock("../api-keys-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api-keys-store.js")>()),
  resolveLiveApiKeyById: () => (world.keyScopes ? { scopes: world.keyScopes } : null),
}));
vi.mock("./caller.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./caller.js")>()),
  // No seat row for a key the tests name without a caller: an endpoint key that is not a harness session's.
  resolveHarnessCaller: () => undefined,
}));

vi.mock("./list-store.js", () => ({
  readHarnessPoolRecord: () => undefined,
  readHarnessPoolRecordStrict: () => ({ status: "absent" as const }),
  readHarnessPoolList: () =>
    world.listed.map((profileId) => ({
      profileId,
      provider: "anthropic",
      phrase: "in_your_plan",
      canBill: false,
      family: true,
    })),
  pluginFamilyReader: () => () => [],
}));
vi.mock("./limit-option.js", () => ({ readHarnessOnLimit: () => "fallover" }));
vi.mock("./place.js", () => ({ placeHarnessAccount: () => undefined }));
vi.mock("./session-pin.js", () => ({ recordSessionAccount: vi.fn(), clearSessionAccount: vi.fn() }));
vi.mock("./waiting.js", () => ({ recordSessionWaiting: vi.fn(), clearSessionWaiting: vi.fn() }));
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

const { openHarnessPool } = await import("./pool.js");
const { accountUseRefusal } = await import("../../agents/auth-profiles/account-use-refusal.js");
const { holdHarnessTurnOrigin, resetHarnessTurnOriginsForTests } =
  await import("../../acp/control-plane/harness-turn-origin.js");

const AT = "2026-12-06T17:00:00.000Z";
const CALLER = { keyId: "ak_1", sessionKey: "agent:coder:acp:one", harness: "claude" };
const off = { allowed: false, by: "operator", at: AT };

function store(): AuthProfileStore {
  const base: AuthProfileStore = {
    version: 1,
    profiles: {
      "anthropic:max": { type: "oauth", provider: "anthropic", expires: 0 },
      "anthropic:pro": { type: "oauth", provider: "anthropic", expires: 0 },
      "anthropic:key": { type: "api_key", provider: "anthropic" },
    },
  };
  // The Use in Arc maps (step 2's shared shapes): max is off for unattended work, pro for other people's use.
  return Object.assign(base, { unattendedUse: { "anthropic:max": off }, othersUse: { "anthropic:pro": off } });
}

function listedNow(): readonly string[] | undefined {
  const pool = openHarnessPool({
    apiKeyId: CALLER.keyId,
    provider: "anthropic",
    caller: CALLER,
    store,
    // Agent use is not what these tests are about: a person's own chat as far as that switch goes.
    personsOwnChat: true,
  });
  return pool.walkOptions.listed;
}

function holdTurn(origin: Parameters<typeof turnUseContext>[0], entry: Parameters<typeof turnUseContext>[1] = {}) {
  return holdHarnessTurnOrigin({
    sessionKey: CALLER.sessionKey,
    runId: "run-1",
    origin,
    useContext: turnUseContext(origin, entry),
  });
}

describe("a harness's pool skips the accounts switched off for its turn", () => {
  afterEach(() => {
    resetHarnessTurnOriginsForTests();
    world.sessionOrigin = undefined;
    world.keyScopes = undefined;
  });

  it("an unattended turn (a scheduled job's mark) skips the account off for unattended work", () => {
    world.listed = ["anthropic:max", "anthropic:pro", "anthropic:key"];
    const release = holdTurn({ origin: "operator", passedOn: false, scheduledJobs: ["job-1"] });
    expect(listedNow()).toEqual(["anthropic:pro", "anthropic:key"]);
    release();
  });

  it("a turn from outside (a contact's message) skips the account off for other people's use", () => {
    world.listed = ["anthropic:max", "anthropic:pro", "anthropic:key"];
    const release = holdTurn({ origin: "direct", passedOn: false }, { inputProvenance: { kind: "external_user" } });
    expect(listedNow()).toEqual(["anthropic:max", "anthropic:key"]);
    release();
  });

  it("a person's own chat keeps both", () => {
    world.listed = ["anthropic:max", "anthropic:pro", "anthropic:key"];
    const release = holdTurn({ origin: "operator", passedOn: false }, { inputProvenance: { kind: "external_user" } });
    expect(listedNow()).toEqual(["anthropic:max", "anthropic:pro", "anthropic:key"]);
    release();
  });

  it("a session Arc started, with no turn held, is inside: an account off for other people's use still serves it", () => {
    world.listed = ["anthropic:max", "anthropic:pro", "anthropic:key"];
    world.sessionOrigin = "operator";
    expect(listedNow()).toEqual(["anthropic:max", "anthropic:pro", "anthropic:key"]);
  });

  it("a session whose row records an outside origin, with no turn held, is from outside", () => {
    world.listed = ["anthropic:max", "anthropic:pro", "anthropic:key"];
    world.sessionOrigin = "direct";
    expect(listedNow()).toEqual(["anthropic:max", "anthropic:key"]);
  });

  it("a session whose row records no origin, with no turn held, is from outside (never the operator's by default)", () => {
    world.listed = ["anthropic:max", "anthropic:pro", "anthropic:key"];
    world.sessionOrigin = undefined;
    expect(listedNow()).toEqual(["anthropic:max", "anthropic:key"]);
  });

  it("the operator's own harness key (mcp.owner) or plain key (completions.owner), with no pool and no turn, is inside", () => {
    world.keyScopes = ["mcp.chat", "mcp.owner", "mcp.model"];
    const pool = openHarnessPool({ apiKeyId: "ak_operator_pc", provider: "anthropic" });
    expect(pool.caller).toBeUndefined();
    expect(pool.walkOptions.turnContext).toEqual({ unattended: false, outside: false });
    expect(accountUseRefusal(store(), "anthropic:pro", pool.walkOptions.turnContext)).toBeUndefined();

    world.keyScopes = ["completions", "completions.owner"];
    const plainPool = openHarnessPool({ apiKeyId: "ak_operator_script", provider: "anthropic" });
    expect(plainPool.caller).toBeUndefined();
    expect(plainPool.walkOptions.turnContext).toEqual({ unattended: false, outside: false });
    expect(accountUseRefusal(store(), "anthropic:pro", plainPool.walkOptions.turnContext)).toBeUndefined();
  });

  it("an endpoint key with no known owner is from outside: an account off for other people's use is refused", () => {
    world.keyScopes = ["mcp.model"];
    const pool = openHarnessPool({ apiKeyId: "ak_someone", provider: "anthropic" });
    expect(pool.walkOptions.turnContext).toEqual({ unattended: false, outside: true });
    expect(accountUseRefusal(store(), "anthropic:pro", pool.walkOptions.turnContext)).toBe("not_for_others");
    world.keyScopes = undefined;
    expect(openHarnessPool({ apiKeyId: "ak_revoked", provider: "anthropic" }).walkOptions.turnContext).toEqual({
      unattended: false,
      outside: true,
    });
  });

  it("a request with no key at all carries no turn context, as before", () => {
    expect(openHarnessPool({ apiKeyId: undefined, provider: "anthropic" }).walkOptions.turnContext).toBeUndefined();
  });

  it("hands the turn's context on to the account walk", () => {
    world.listed = ["anthropic:key"];
    const release = holdTurn({ origin: "operator", passedOn: false, scheduledJobs: ["job-1"] });
    const pool = openHarnessPool({
      apiKeyId: CALLER.keyId,
      provider: "anthropic",
      caller: CALLER,
      store,
      personsOwnChat: true,
    });
    expect(pool.walkOptions.turnContext).toEqual({ unattended: true, outside: false });
    release();
  });
});
