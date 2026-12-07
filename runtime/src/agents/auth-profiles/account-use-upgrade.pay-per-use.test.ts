import { describe, expect, it } from "vitest";
import { ROUTING_KINDS } from "../../canon/routing-kinds.js";
import { recordAccountUsesInStore } from "./account-use-upgrade.js";
import { accountUse } from "./account-use.js";
import { profileRoutabilityOfKind, providerRoutability, servedKindsOfStoredProfile } from "./routability.js";
import type { AuthProfileStore } from "./types.js";

// An upgrade never makes a pay-per-use account automatic for any kind; only the operator's yes may (the lead's rule,
// after a 16 Nov upgrade turned OpenRouter automatic with `by: "upgrade"`). The account-use upgrade (Use in Arc,
// T-1206, section 05) writes no place, no kind and no yes, and no "on" where a switch's default is already on. It
// records "Other people's use" off for an account that can add to a bill (Frank, 7 Dec 2026, 00:14: "Yes, off for
// pay-per-use accounts"): contacts, callers and public agents no longer use it until the operator turns it back on.
// Refusing such a turn is step 7's (`not_for_others`, #1018); here the stored switch and its reading are proved.

const NOW = Date.parse("2026-12-06T23:30:00.000Z");
const KEY = "openai:billing";
const ROUTER = "openrouter:default";
const PLAN = "openai-codex:default";
const OFF_BY_UPGRADE = { allowed: false, by: "upgrade", at: new Date(NOW).toISOString() };
const OPERATOR_ON = { allowed: true, by: "operator", at: "2026-12-01T10:00:00.000Z" };

/** Two pay-per-use keys the operator never made automatic, and a ChatGPT plan sign-in. */
function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [KEY]: { type: "api_key", provider: "openai", key: "test-openai-key" }, // secret-scan-ok
      [ROUTER]: { type: "api_key", provider: "openrouter", key: "test-openrouter-key" }, // secret-scan-ok
      [PLAN]: { type: "oauth", provider: "openai-codex", access: "a", refresh: "r", expires: 1 }, // secret-scan-ok
    },
    accountPlace: { [KEY]: "not_routable", [ROUTER]: "not_routable" },
    accountYesSince: Date.parse("2026-11-16T00:00:00.000Z"),
  } as AuthProfileStore;
}

describe("pay-per-use keys with no automatic place, after the upgrade", () => {
  it("are routable for exactly the kinds they were before, every kind", () => {
    const before = store();
    const after = store();
    expect(recordAccountUsesInStore(after, NOW)).toBeDefined();
    for (const kind of ROUTING_KINDS) {
      for (const profileId of [KEY, ROUTER, PLAN]) {
        expect({ kind, profileId, account: profileRoutabilityOfKind({ store: after, profileId, kind }) }).toEqual({
          kind,
          profileId,
          account: profileRoutabilityOfKind({ store: before, profileId, kind }),
        });
      }
      for (const provider of ["openai", "openrouter", "openai-codex"]) {
        expect({ kind, provider, answer: providerRoutability({ store: after, provider, kind, now: NOW }) }).toEqual({
          kind,
          provider,
          answer: providerRoutability({ store: before, provider, kind, now: NOW }),
        });
      }
    }
  });

  it("get no place, no yes, no Use in Arc, no agents switch and no unattended work: only others' use off", () => {
    const after = store();
    const recorded = recordAccountUsesInStore(after, NOW);
    const { accountUseSince, othersUse, ...rest } = after;
    expect(accountUseSince).toBe(NOW);
    expect(othersUse).toEqual({ [KEY]: OFF_BY_UPGRADE, [ROUTER]: OFF_BY_UPGRADE });
    expect(rest).toEqual(store());
    expect(recorded?.othersOff.map((account) => account.profileId)).toEqual([KEY, ROUTER]);
    // Each keeps the kinds it serves, which the notice names as what outsiders lose.
    for (const account of recorded?.othersOff ?? []) {
      expect(account.kinds, account.profileId).toEqual(servedKindsOfStoredProfile(store(), account.profileId));
      expect(account.kinds?.length, account.profileId).toBeGreaterThan(0);
    }
  });

  it("read others' use off, and every other switch exactly as before", () => {
    const before = store();
    const after = store();
    recordAccountUsesInStore(after, NOW);
    for (const profileId of [KEY, ROUTER]) {
      expect(accountUse(after, profileId, "others")).toMatchObject({ allowed: false, setting: OFF_BY_UPGRADE });
      for (const kind of ["arc", "agents", "unattended"] as const) {
        expect(accountUse(after, profileId, kind)).toEqual(accountUse(before, profileId, kind));
      }
      expect(accountUse(after, profileId, "unattended")).toMatchObject({ allowed: true, default: "on" });
      expect(accountUse(after, profileId, "unattended")?.setting).toBeUndefined();
    }
  });

  it("a plan sign-in gets nothing written, and reads every switch as before", () => {
    const before = store();
    const after = store();
    recordAccountUsesInStore(after, NOW);
    for (const kind of ["arc", "agents", "unattended", "others"] as const) {
      expect(accountUse(after, PLAN, kind)).toEqual(accountUse(before, PLAN, kind));
      expect(accountUse(after, PLAN, kind)?.setting).toBeUndefined();
    }
  });

  it("a billing account that could do unattended work before the upgrade keeps it, and is listed for the notice", () => {
    // An Nvidia key (per token, no plan) and a router copy of Kimi kept as an API account: each gets exactly the
    // recorded unattended on and others' use off, and nothing else: no Use in Arc, agents switch, place, kind or yes.
    const NVIDIA = "nvidia:default";
    const KIMI_COPY = "kimi:via:cliproxy:k1";
    const fresh = (): AuthProfileStore =>
      ({
        version: 1,
        profiles: {
          [NVIDIA]: { type: "api_key", provider: "nvidia", key: "test-nvidia-key" }, // secret-scan-ok
          [KIMI_COPY]: {
            type: "api_key",
            provider: "kimi",
            key: "test-router-client-k1", // secret-scan-ok
            accountKind: "api",
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "k1",
              ref: "auth-k1",
              label: "CLIProxyAPI",
            },
          },
        },
      }) as unknown as AuthProfileStore;
    const after = fresh();
    const recorded = recordAccountUsesInStore(after, NOW);
    const ON_BY_UPGRADE = { allowed: true, by: "upgrade", at: new Date(NOW).toISOString() };
    const { accountUseSince, unattendedUse, othersUse, ...rest } = after;
    expect(accountUseSince).toBe(NOW);
    expect(unattendedUse).toEqual({ [NVIDIA]: ON_BY_UPGRADE, [KIMI_COPY]: ON_BY_UPGRADE });
    expect(othersUse).toEqual({ [NVIDIA]: OFF_BY_UPGRADE, [KIMI_COPY]: OFF_BY_UPGRADE });
    expect(rest).toEqual(fresh());
    expect(recorded?.unattendedBilling.map((account) => account.profileId)).toEqual([NVIDIA, KIMI_COPY]);
    // A router copy stored without its served kinds still records; its notice entry just names no kinds.
    expect(recorded?.othersOff.map((account) => [account.profileId, account.kinds === undefined])).toEqual([
      [NVIDIA, false],
      [KIMI_COPY, true],
    ]);
    for (const kind of ROUTING_KINDS) {
      for (const profileId of [NVIDIA, KIMI_COPY]) {
        expect(profileRoutabilityOfKind({ store: after, profileId, kind })).toEqual(
          profileRoutabilityOfKind({ store: fresh(), profileId, kind }),
        );
      }
    }
  });

  it("leaves the operator's own others' use as they set it", () => {
    const after: AuthProfileStore = { ...store(), othersUse: { [KEY]: OPERATOR_ON } };
    const recorded = recordAccountUsesInStore(after, NOW);
    expect(after.othersUse?.[KEY]).toEqual(OPERATOR_ON);
    expect(accountUse(after, KEY, "others")?.allowed).toBe(true);
    expect(after.othersUse?.[ROUTER]).toEqual(OFF_BY_UPGRADE);
    expect(recorded?.othersOff.map((account) => account.profileId)).toEqual([ROUTER]);
  });
});
