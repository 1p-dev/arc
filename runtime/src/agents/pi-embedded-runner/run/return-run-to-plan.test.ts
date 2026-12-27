import { describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { AuthProfileStore } from "../../auth-profiles/types.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";
import { returnRunToPlan } from "./return-run-to-plan.js";

vi.mock("../../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../plugins/provider-runtime.js")>()),
  readProviderPlacementProfileWithPlugin: () => undefined,
}));

// This copy does not carry the sign-in add-on a plan account of this provider needs: answer as an install with it.
vi.mock("../../../canon/provider-extension-installed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../canon/provider-extension-installed.js")>()),
  isProviderExtensionInstalled: () => true,
  providerExtensionInstalledState: () => "installed" as const,
}));

const PLAN = "anthropic:plan";
const KEY = "anthropic:key";
const HOUR = 60 * 60 * 1000;

const store = (over: Partial<AuthProfileStore> = {}): AuthProfileStore =>
  ({
    version: 1,
    profiles: {
      [PLAN]: { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: Date.now() + HOUR },
      [KEY]: { type: "api_key", provider: "anthropic", key: "k" }, // secret-scan-ok -- a test fixture
    },
    order: { anthropic: [PLAN, KEY] },
    accountPlace: { [PLAN]: "routable", [KEY]: "routable" },
    ...over,
  }) as AuthProfileStore;

const row = (): SessionEntry => ({
  sessionId: "s",
  updatedAt: 1,
  authProfileOverride: KEY,
  authProfileOverrideSource: "auto",
  authProfileMove: { from: PLAN, to: KEY, at: 1, cause: "unavailable" },
});

/** The move written on the chat's row as a message that waited starts its turn. */
async function moved(run: Partial<RunEmbeddedPiAgentParams> = {}, held = store()) {
  const persist = vi.fn(async () => {});
  await returnRunToPlan(
    {
      sessionId: "s",
      sessionKey: "agent:main:chat:one",
      provider: "anthropic",
      model: "claude-opus-5-5",
      authProfileId: KEY,
      authProfileIdSource: "auto",
      ...run,
    } as RunEmbeddedPiAgentParams,
    { readRow: row, readStore: () => held, persist },
  );
  return persist.mock.calls.map(([move]: unknown[]) => move);
}

describe("a message that waited behind a turn, in a chat on an account that bills per use", () => {
  it("takes the chat back to its plan as its own turn starts, whichever account it was queued with", async () => {
    const back = [expect.objectContaining({ from: KEY, to: PLAN, cause: "back_to_plan" })];
    expect(await moved()).toEqual(back);
    expect(await moved({ authProfileId: PLAN })).toEqual(back);
  });

  it("goes by the account in the chat's model, wherever the pool's order has it", async () => {
    const keyFirst = store({ order: { anthropic: [KEY, PLAN] } });
    const config = { auth: { placement: { strategy: "fill" } } } as RunEmbeddedPiAgentParams["config"];
    expect(await moved({ config }, keyFirst)).toEqual([]);
    expect(await moved({ config, pickedAccountId: PLAN }, keyFirst)).toEqual([
      expect.objectContaining({ from: KEY, to: PLAN, cause: "back_to_plan" }),
    ]);
  });

  it("does not while the plan can't serve", async () => {
    const limited = store({ usageStats: { [PLAN]: { usageCooldownUntil: Date.now() + HOUR } } });
    expect(await moved({}, limited)).toEqual([]);
  });

  it("does not in a turn that goes on, for a picked account, or for a run that leaves the chat's account alone", async () => {
    expect(await moved({ resumeFailedTurn: true })).toEqual([]);
    expect(await moved({ isFallbackRetry: true })).toEqual([]);
    expect(await moved({ authProfileIdSource: "user" })).toEqual([]);
    expect(await moved({ keepSessionAccount: true })).toEqual([]);
    expect(await moved({ allowedProfileIds: [KEY] })).toEqual([]);
  });
});
