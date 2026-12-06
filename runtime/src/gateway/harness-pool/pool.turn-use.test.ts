import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { turnUseContext } from "../../sessions/turn-use-context.js";

// A harness's pool and the "Unattended work" and "Other people's use" switches (Use in Arc, T-1206): for an unattended
// turn (a scheduled job's mark) the pool drops the accounts switched off for unattended work; for a turn from outside,
// those switched off for other people's use; a person's own chat keeps both. The turn is the one its delivering door
// held (`harness-turn-origin.ts`), and a session with no turn held is judged as from outside (fail closed).

const world = vi.hoisted(() => ({ listed: [] as string[] }));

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
  afterEach(() => resetHarnessTurnOriginsForTests());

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

  it("a session with no turn held is judged unknown: from outside, not unattended", () => {
    world.listed = ["anthropic:max", "anthropic:pro", "anthropic:key"];
    expect(listedNow()).toEqual(["anthropic:max", "anthropic:key"]);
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
