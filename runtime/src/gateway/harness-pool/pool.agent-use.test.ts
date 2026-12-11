import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";

// A harness's pool and the "Let my agents use it" switch (A-1127-11): for any turn but a person's own chat, the pool
// offers only the accounts agents may use; a person's own chat uses every account in it. When none is left, the
// delivering door has already refused the turn with its sentence (`harness-permissions/agent-use.ts`), so the pool
// offers none and the endpoint answers as any pool with no account.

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

const AT = "2026-11-27T10:00:00.000Z";
const CALLER = { keyId: "ak_1", sessionKey: "agent:coder:acp:one", harness: "claude" };

function store(agentUse: AuthProfileStore["agentUse"]): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:max": { type: "oauth", provider: "anthropic", expires: 0 },
      "anthropic:pro": { type: "oauth", provider: "anthropic", expires: 0 },
      "anthropic:key": { type: "api_key", provider: "anthropic" },
    },
    ...(agentUse ? { agentUse } : {}),
  };
}

const off = { allowed: false, by: "operator", at: AT };

function listedFor(params: { agentUse: AuthProfileStore["agentUse"]; personsOwnChat?: boolean }) {
  const pool = openHarnessPool({
    apiKeyId: CALLER.keyId,
    provider: "anthropic",
    caller: CALLER,
    store: () => store(params.agentUse),
    ...(params.personsOwnChat !== undefined ? { personsOwnChat: params.personsOwnChat } : {}),
  });
  return pool.walkOptions.listed;
}

describe("a harness's pool skips the accounts agents may not use", () => {
  afterEach(() => resetHarnessTurnOriginsForTests());

  it("skips an account whose switch is off, for a turn that is not a person's own chat", () => {
    world.listed = ["anthropic:max", "anthropic:pro", "anthropic:key"];
    expect(listedFor({ agentUse: { "anthropic:max": off }, personsOwnChat: false })).toEqual([
      "anthropic:pro",
      "anthropic:key",
    ]);
  });

  it("offers none when every account in it is off", () => {
    world.listed = ["anthropic:max", "anthropic:pro"];
    expect(listedFor({ agentUse: { "anthropic:max": off, "anthropic:pro": off }, personsOwnChat: false })).toEqual([]);
  });

  it("uses every account for a person's own chat", () => {
    world.listed = ["anthropic:max", "anthropic:pro"];
    expect(listedFor({ agentUse: { "anthropic:max": off, "anthropic:pro": off }, personsOwnChat: true })).toEqual([
      "anthropic:max",
      "anthropic:pro",
    ]);
  });

  it("reads the verdict its delivering door held with the turn, and judges a session with no turn held outside", () => {
    world.listed = ["anthropic:max", "anthropic:pro"];
    const agentUse = { "anthropic:max": off };
    expect(listedFor({ agentUse })).toEqual(["anthropic:pro"]);
    const release = holdHarnessTurnOrigin({
      sessionKey: CALLER.sessionKey,
      runId: "run-1",
      origin: { origin: "operator", passedOn: false },
      personsOwnChat: true,
    });
    expect(listedFor({ agentUse })).toEqual(["anthropic:max", "anthropic:pro"]);
    release();
    expect(listedFor({ agentUse })).toEqual(["anthropic:pro"]);
  });
});
