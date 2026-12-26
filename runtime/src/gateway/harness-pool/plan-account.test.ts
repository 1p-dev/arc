import { describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { credentialIdentity } from "./credential-identity.js";
import { harnessPoolList, type HarnessPoolRecord } from "./list.js";
import { harnessPoolRoutingAccount } from "./plan-account.js";

// Whether Arc holds an account to route a harness through its endpoint (`acp/control-plane/harness-endpoint.ts`): an
// account of its own list that cannot bill, resting or not. A key that can bill never routes a harness onto its own
// family's model by itself, not even one the operator put in the list; for a model outside its family (OpenCode on
// anything) one the operator put there with their yes does.

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function store(profiles: Record<string, unknown>, extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return { version: 1, profiles, ...extra } as unknown as AuthProfileStore;
}

const signIn = {
  type: "oauth",
  provider: "anthropic",
  access: "tok",
  refresh: "r",
  expires: NOW + HOUR,
};
const apiKey = { type: "api_key", provider: "anthropic", key: "sk-test" }; // secret-scan-ok: a test fixture

const family = (provider: string) => (provider === "anthropic" ? ["claude"] : []);

function has(s: AuthProfileStore, providers = ["anthropic"], record?: HarnessPoolRecord, harness = "claude"): boolean {
  return (
    harnessPoolRoutingAccount({
      harness,
      store: s,
      now: NOW,
      readProviders: () => providers,
      readList: (name, st) => harnessPoolList({ harness: name, record, store: st, familyHarnessesOf: family }),
      familyHarnessesOf: family,
    }) === "routes"
  );
}

describe("a harness's plan account", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))("is a sign-in in its pool, resting or not", () => {
    expect(has(store({ "anthropic:work": signIn }))).toBe(true);
    expect(
      has(
        store(
          { "anthropic:work": signIn },
          { usageStats: { "anthropic:work": { usageCooldownUntil: NOW + 3 * HOUR, usageCooldownReason: "5h-limit" } } },
        ),
      ),
    ).toBe(true);
  });

  it("is never a key that can bill, so a harness with only such keys keeps its own login", () => {
    expect(has(store({ "anthropic:key": apiKey }))).toBe(false);
    // Not even one the operator put in the list with their yes: it serves a session already routed, in its place.
    const withYes = {
      accounts: [
        { profileId: "anthropic:key", yes: { at: NOW, via: "page" as const, phrase: "pay_per_use" as const } },
      ],
    };
    expect(has(store({ "anthropic:key": apiKey }), ["anthropic"], withYes)).toBe(false);
  });

  it("is not a sign-in someone took out of the harness's list", () => {
    expect(has(store({ "anthropic:work": signIn }), ["anthropic"], { accounts: [], out: ["anthropic:work"] })).toBe(
      false,
    );
  });

  it("is none for a pool with no accounts, or a provider the harness's pool does not name", () => {
    expect(has(store({}))).toBe(false);
    expect(has(store({ "anthropic:work": signIn }), ["openai-codex"])).toBe(false);
    expect(has(store({ "anthropic:work": signIn }), [])).toBe(false);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "is read in the provider the harness's model comes from, not in a later one of its rule",
    () => {
      // A rule whose first model is another provider's: the harness calls that provider, so a sign-in further down the
      // chain does not route it.
      expect(has(store({ "anthropic:work": signIn }), ["openai", "anthropic"])).toBe(false);
      expect(has(store({ "anthropic:work": signIn }), ["anthropic", "openai"])).toBe(true);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "is asked of each routing entry on its own: the account one names, or any for one that names none",
    () => {
      const ask = (...models: { id: string; profileId?: string }[]) =>
        harnessPoolRoutingAccount({
          harness: "claude",
          store: store({ "anthropic:work": signIn }),
          now: NOW,
          readCandidates: () => ({
            providers: ["anthropic"],
            models: models.map((model) => ({ provider: "anthropic", ...model })),
          }),
          readList: (name, st) =>
            harnessPoolList({ harness: name, record: undefined, store: st, familyHarnessesOf: family }),
          familyHarnessesOf: family,
        });
      const gone = { id: "claude-opus-5-5", profileId: "anthropic:gone" };
      expect(ask(gone)).toBe("no-account");
      expect(ask({ id: "claude-opus-5-5", profileId: "anthropic:work" })).toBe("routes");
      expect(ask(gone, { id: "claude-sonnet-5-5" })).toBe("routes");
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "is not one used only when picked while another of its provider is on for chat, unless the model names it",
    () => {
      const two = store(
        { "anthropic:kept": signIn, "anthropic:on": signIn },
        { accountPlace: { "anthropic:kept": "not_routable" } },
      );
      // The one that is on is out of this harness's list, so only the kept one is left in it.
      const record = { accounts: [], out: ["anthropic:on"] };
      expect(has(two, ["anthropic"], record)).toBe(false);
      const unnamed = harnessPoolRoutingAccount({
        harness: "claude",
        store: two,
        now: NOW,
        readProviders: () => ["anthropic"],
        readList: (name, st) => harnessPoolList({ harness: name, record, store: st, familyHarnessesOf: family }),
        familyHarnessesOf: family,
      });
      expect(unnamed).toBe("only-when-picked");
      const named = harnessPoolRoutingAccount({
        harness: "claude",
        store: two,
        now: NOW,
        readCandidates: () => {
          const model = { provider: "anthropic", id: "claude-opus-5-5", profileId: "anthropic:kept" };
          return { providers: ["anthropic"], models: [model], pinned: model } as never;
        },
        readList: (name, st) => harnessPoolList({ harness: name, record, store: st, familyHarnessesOf: family }),
        familyHarnessesOf: family,
      });
      expect(named).toBe("routes");
      // The same account named by an agent is no person's pick.
      const byAgent = harnessPoolRoutingAccount({
        harness: "claude",
        store: two,
        now: NOW,
        readCandidates: () => {
          const model = {
            provider: "anthropic",
            id: "claude-opus-5-5",
            profileId: "anthropic:kept",
            notByPerson: true,
          };
          return { providers: ["anthropic"], models: [model], pinned: model } as never;
        },
        readList: (name, st) => harnessPoolList({ harness: name, record, store: st, familyHarnessesOf: family }),
        familyHarnessesOf: family,
      });
      expect(byAgent).toBe("only-when-picked");
    },
  );

  it("is not an account the operator parked", () => {
    expect(
      has(store({ "anthropic:work": signIn }, { operatorDisabled: { "anthropic:work": { at: NOW - HOUR } } } as never)),
    ).toBe(false);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "is, for a model outside the harness's own family, a key that bills which the operator put in its list with a yes",
    () => {
      // OpenCode has no family: its list starts empty, and what the operator puts in it (with their yes, for a key that
      // bills) is what it runs on through Arc.
      const keyStore = store({ "anthropic:key": apiKey });
      const yes = { at: NOW, via: "page" as const, phrase: "pay_per_use" as const };
      const withYes = {
        accounts: [
          { profileId: "anthropic:key", yes: { ...yes, fingerprint: credentialIdentity(keyStore, "anthropic:key") } },
        ],
      };
      expect(has(keyStore, ["anthropic"], withYes, "opencode")).toBe(true);
      // The same yes on Claude Code's own family's model routes nothing: it would move Claude Code off its own login.
      expect(has(keyStore, ["anthropic"], withYes, "claude")).toBe(false);
      // Not even when the provider's plugin cannot be read and names no family: Claude Code's own provider is its family.
      expect(
        harnessPoolRoutingAccount({
          harness: "claude",
          store: keyStore,
          now: NOW,
          readProviders: () => ["anthropic"],
          readList: (name, st) =>
            harnessPoolList({ harness: name, record: withYes, store: st, familyHarnessesOf: () => [] }),
          familyHarnessesOf: () => [],
        }),
      ).toBe("no-account");
      // Not without the yes: the list holds it as needing the operator's OK, and it serves nothing.
      expect(
        has(
          store({ "anthropic:key": apiKey }),
          ["anthropic"],
          { accounts: [{ profileId: "anthropic:key" }] },
          "opencode",
        ),
      ).toBe(false);
      // And nothing by itself: a family-less harness's list is empty until someone fills it.
      expect(has(store({ "anthropic:work": signIn }), ["anthropic"], undefined, "opencode")).toBe(false);
      expect(
        has(
          store({ "anthropic:work": signIn }),
          ["anthropic"],
          { accounts: [{ profileId: "anthropic:work" }] },
          "opencode",
        ),
      ).toBe(true);
    },
  );
});

// instance.example.com, 21 Nov: an agent with no model on a harness with no family and no rule, and a Claude sign-in in its list,
// was not routed, so it started on the harness's own login and was told to sign it in.
describe("the provider a harness with no family routes to", () => {
  const signedIn = store({ "anthropic:work": signIn });
  const route = (pinned?: string) =>
    harnessPoolRoutingAccount({
      harness: "opencode",
      store: signedIn,
      now: NOW,
      readProviders: () => [],
      readList: (name, st) =>
        harnessPoolList({
          harness: name,
          record: { accounts: [{ profileId: "anthropic:work" }] },
          store: st,
          familyHarnessesOf: family,
        }),
      familyHarnessesOf: family,
      ...(pinned ? { pinned } : {}),
    });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "is the provider of the model pinned on its session, so a Claude model routes on the Claude sign-in in its list",
    () => {
      expect(route("anthropic/claude-sonnet-5")).toBe("routes");
    },
  );

  it("is none without a model, which says so rather than that no account serves it", () => {
    expect(route()).toBe("no-model");
    expect(route("  ")).toBe("no-model");
  });

  it("finds no account for a model whose provider has none in its list", () => {
    expect(route("openai/gpt-5.5")).toBe("no-account");
  });
});

// Lane O, 22 Nov 2026: GitHub Copilot CLI has no sign-in of its own in Arc, so there is no free login
// to keep it on. A key that bills routes it on its own family's model once it is in its list with the
// operator's yes, and not before.
describe("a harness with no sign-in of its own", () => {
  const googleKey = { type: "api_key", provider: "google", key: "AIza-test" }; // secret-scan-ok: a test fixture
  const noFamily = () => [];

  function routes(s: AuthProfileStore, record?: HarnessPoolRecord): boolean {
    return (
      harnessPoolRoutingAccount({
        harness: "copilot",
        store: s,
        now: NOW,
        readProviders: () => ["google"],
        readList: (name, st) => harnessPoolList({ harness: name, record, store: st, familyHarnessesOf: noFamily }),
        familyHarnessesOf: noFamily,
      }) === "routes"
    );
  }

  it("is routed by a key that bills once the operator said yes to it for that harness", () => {
    const s = store({ "google:default": googleKey });
    const fingerprint = credentialIdentity(s, "google:default");
    const withYes = {
      accounts: [
        {
          profileId: "google:default",
          yes: {
            at: NOW,
            via: "card" as const,
            phrase: "pay_per_use" as const,
            ...(fingerprint ? { fingerprint } : {}),
          },
        },
      ],
    };
    expect(routes(s, withYes)).toBe(true);
  });

  it("is not routed by that key before the yes, nor by a yes given for another key under the same id", () => {
    const s = store({ "google:default": googleKey });
    expect(routes(s)).toBe(false);
    expect(routes(s, { accounts: [{ profileId: "google:default" }] })).toBe(false);
    const staleYes = {
      accounts: [
        {
          profileId: "google:default",
          yes: { at: NOW, via: "card" as const, phrase: "pay_per_use" as const, fingerprint: "key:0000000000000000" },
        },
      ],
    };
    expect(routes(s, staleYes)).toBe(false);
  });
});

// A session on a routing profile (lane W) falls along it at its start: any of its profile's models whose provider an
// account in the harness's list can serve routes it, not only the first.
describe("a harness's plan account, for a session on a routing profile", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "routes it on a later model of its profile when its list holds an account for that model's provider alone",
    () => {
      const route = harnessPoolRoutingAccount({
        harness: "claude",
        store: store({ "anthropic:work": signIn }),
        now: NOW,
        readCandidates: () => ({
          profile: "mixed",
          models: [
            { provider: "openai", id: "gpt-6" },
            { provider: "anthropic", id: "claude-opus-5-5" },
          ],
          providers: ["openai", "anthropic"],
        }),
        readList: (name, st) =>
          harnessPoolList({ harness: name, record: undefined, store: st, familyHarnessesOf: family }),
        familyHarnessesOf: family,
      });
      expect(route).toBe("routes");
    },
  );

  it("finds no account when no provider of its profile has one in its list", () => {
    const route = harnessPoolRoutingAccount({
      harness: "claude",
      store: store({ "anthropic:work": signIn }),
      now: NOW,
      readCandidates: () => ({ profile: "gpt", models: [{ provider: "openai", id: "gpt-6" }], providers: ["openai"] }),
      readList: (name, st) =>
        harnessPoolList({ harness: name, record: undefined, store: st, familyHarnessesOf: family }),
      familyHarnessesOf: family,
    });
    expect(route).toBe("no-account");
  });
});
