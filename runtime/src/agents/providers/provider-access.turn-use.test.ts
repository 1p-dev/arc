/**
 * The provider access seam judges the turn a key is for (T-1207, "Other people's use covers side calls"): an account
 * off for other people's use never serves an outsider's turn, a call that names no turn inside no run is an unknown
 * turn (outside), a run's turn reaches a call that passes nothing, and when every account is refused the answer names
 * the account and the one switch, never the keyless answer.
 */
import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { OUTSIDE_ANY_TURN, runInTurnUseScope } from "../turn-use-scope.js";
import {
  productionProviderAccessDeps,
  type ProviderAccessDeps,
  providerAccessStatus,
  resolveProviderAccess,
} from "./provider-access.js";

const OFF_KEY = "fixture-off-key"; // secret-scan-ok: inert fixture
const ON_KEY = "fixture-on-key"; // secret-scan-ok: inert fixture
const OFF = { allowed: false, by: "operator", at: "2026-12-07T10:00:00.000Z" };
const OUTSIDER = { outside: true, unattended: false };
const INSIDE = { outside: false, unattended: false };

function store(withOn: boolean): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "brave:off": { type: "api_key", provider: "brave", key: OFF_KEY },
      ...(withOn ? { "brave:on": { type: "api_key", provider: "brave", key: ON_KEY } } : {}),
    },
    order: { brave: withOn ? ["brave:off", "brave:on"] : ["brave:off"] },
    othersUse: { "brave:off": OFF },
  } as AuthProfileStore;
}

function deps(held: AuthProfileStore): ProviderAccessDeps {
  return {
    ...productionProviderAccessDeps,
    authStore: () => held,
    providerRow: () => undefined,
    resolveKey: async ({ profileId }) => (profileId === "brave:off" ? OFF_KEY : ON_KEY),
  };
}

describe("the provider access seam for a turn (T-1207)", () => {
  it("passes over an account off for other people's use in an outsider's turn, and takes the next", async () => {
    const held = store(true);
    await expect(
      resolveProviderAccess({ provider: "brave", turnContext: OUTSIDER, preferredProfile: "brave:off" }, deps(held)),
    ).resolves.toMatchObject({ ok: true, profileId: "brave:on" });
  });

  it("serves the operator's own turn and a caller outside any turn with it", async () => {
    const held = store(false);
    for (const turnContext of [INSIDE, OUTSIDE_ANY_TURN]) {
      await expect(resolveProviderAccess({ provider: "brave", turnContext }, deps(held))).resolves.toMatchObject({
        ok: true,
        profileId: "brave:off",
      });
    }
  });

  it("judges a call that names no turn, inside no run, as an unknown turn: refused", () => {
    expect(providerAccessStatus({ provider: "brave" }, deps(store(false)))).toMatchObject({
      ok: false,
      reason: "not-for-others",
    });
  });

  it("refuses every refused account with its one switch, never the keyless answer; an outsider reads the reason only", async () => {
    const answer = await resolveProviderAccess({ provider: "brave", turnContext: OUTSIDER }, deps(store(false)));
    expect(answer).toEqual({
      ok: false,
      provider: "brave",
      reason: "not-for-others",
      profileId: "brave:off",
      refusal: "not_for_others",
      // The reader is the outsider (T-1207 Done Gate): no account, key or "turn it on" in the sentence.
      message: "This isn't used for other people's chats.",
    });
    expect(JSON.stringify(answer)).not.toMatch(/unattended/);
  });

  it("takes the run's turn for a call that passes nothing, and never widens an outsider's run", async () => {
    const held = store(false);
    await runInTurnUseScope(OUTSIDER, async () => {
      expect(providerAccessStatus({ provider: "brave" }, deps(held))).toMatchObject({
        ok: false,
        reason: "not-for-others",
      });
      expect(providerAccessStatus({ provider: "brave", turnContext: INSIDE }, deps(held))).toMatchObject({ ok: false });
      expect(providerAccessStatus({ provider: "brave", turnContext: OUTSIDE_ANY_TURN }, deps(held))).toMatchObject({
        ok: false,
      });
    });
    await runInTurnUseScope(INSIDE, async () => {
      expect(providerAccessStatus({ provider: "brave" }, deps(held))).toMatchObject({
        ok: true,
        profileId: "brave:off",
      });
    });
  });

  it("names the unattended switch alone for an unattended turn", () => {
    const held = store(false);
    held.unattendedUse = { "brave:off": OFF };
    delete held.othersUse;
    expect(
      providerAccessStatus({ provider: "brave", turnContext: { outside: false, unattended: true } }, deps(held)),
    ).toMatchObject({
      ok: false,
      reason: "not-for-unattended",
      refusal: "not_for_unattended",
    });
  });
});
