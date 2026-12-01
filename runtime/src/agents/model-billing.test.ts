import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import { accountField } from "../canon/account-kind.js";
import { accountPlanMetadata } from "../canon/account-plan.js";
import { PAID_EXTRA_METADATA_KEY } from "../canon/billing-phrase.js";
import { resolveAuthStorePathForDisplay } from "./auth-profiles/paths.js";
import { AWS_SDK_CREDENTIALS_MARKER, GCP_VERTEX_CREDENTIALS_MARKER } from "./model-auth-markers.js";
import {
  accountKindOfProfile,
  accountKindServed,
  billingPhraseOfAccount,
  billingPhraseServingKind,
  isSubscriptionServed,
  storedAccountIdsOf,
  storedAccountProvider,
} from "./model-billing.js";
import { isSubscriptionServedByStore } from "./subscription-served.js";

/**
 * The auth-store PATH is stubbed so each case can point at its own fixture.
 *
 * In the plugin this suite got that for free: it imported the path helper
 * through `player-one/plugin-sdk/agent-runtime`, and the plugin harness aliases every
 * seam subpath to a `vi.fn()` mock. In the runtime the module is real, so the
 * mock has to be stated -- otherwise `vi.mocked(...)` throws and, worse, a
 * version that merely stopped throwing would read the DEVELOPER'S OWN auth
 * store. Only the path is stubbed; the reading and the classification are the
 * real ones.
 */
vi.mock("./auth-profiles/paths.js", () => ({
  resolveAuthStorePathForDisplay: vi.fn(),
}));

/**
 * #524 (Zendesk 2381): a customer's active Claude Max 20x account, connected
 * through Claude Code OAuth, was classified non-subscription for automatic
 * routing while its own account row showed the Max plan. The lookup only ever
 * inspected `anthropic:default`, so a Max account connected as a second or
 * named account could not be seen.
 *
 * The question is asked of the PROVIDER, so every row below is a store shape
 * for one instance and the claim is: any OAuth credential of a provider whose
 * catalogue says an OAuth sign-in is a plan proves the subscription. The
 * providers are the fixture's, so the claim holds whatever the real catalogue
 * lists.
 */

let storeDir: string | null = null;

const writeStore = (profiles: Record<string, unknown>): void => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-billing-"));
  const storePath = path.join(storeDir, "auth-profiles.json");
  fs.writeFileSync(storePath, JSON.stringify({ version: 1, profiles }));
  vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
};

beforeEach(() => {
  vi.mocked(resolveAuthStorePathForDisplay).mockReset();
  // Default posture: no readable store at all.
  vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(
    path.join(os.tmpdir(), "model-billing-absent", "auth-profiles.json"),
  );
});

afterEach(() => {
  if (storeDir) {
    fs.rmSync(storeDir, { recursive: true, force: true });
    storeDir = null;
  }
});

const OAUTH = (provider: string) => ({ type: "oauth", provider, access: "x", refresh: "y" });
const API_KEY = (provider: string) => ({ type: "api_key", provider, key: "sk-test" });

// Fixture providers (test/fixtures/models), one per way the catalogue answers:
// an OAuth sign-in is a plan; every account is; an account can be marked on
// one; and none of these (per token).
const OAUTH_PLAN = () => fixtureModel("oauth-priced").provider;
const ALWAYS = () => fixtureModel("always-default").provider;
const SWITCH = () => fixtureModel("plan-priced").provider;
const PER_TOKEN = () => fixtureModel("api-flagship").provider;

describe('isSubscriptionServed: any OAuth credential of an "oauth" provider proves the subscription', () => {
  useFixtureCatalogue();

  it.each([
    {
      name: "the plan account is a NAMED account, not :default (the #524 shape)",
      profiles: () => ({ [`${OAUTH_PLAN()}:frank`]: OAUTH(OAUTH_PLAN()) }),
      provider: OAUTH_PLAN,
      expected: true,
    },
    {
      name: "mixed instance: an API key holds :default and the plan account sits beside it",
      profiles: () => ({
        [`${OAUTH_PLAN()}:default`]: API_KEY(OAUTH_PLAN()),
        [`${OAUTH_PLAN()}:frank`]: OAUTH(OAUTH_PLAN()),
      }),
      provider: OAUTH_PLAN,
      expected: true,
    },
    {
      name: "a static sign-in token (a Claude setup token) proves it too",
      profiles: () => ({ [`${OAUTH_PLAN()}:setup`]: { type: "token", provider: OAUTH_PLAN(), token: "t" } }),
      provider: OAUTH_PLAN,
      expected: true,
    },
    {
      name: "the only credential is an API key",
      profiles: () => ({ [`${OAUTH_PLAN()}:default`]: API_KEY(OAUTH_PLAN()) }),
      provider: OAUTH_PLAN,
      expected: false,
    },
    {
      name: "a legacy row with no provider field falls back to its id prefix",
      profiles: () => ({ [`${OAUTH_PLAN()}:legacy`]: { type: "oauth", access: "x" } }),
      provider: OAUTH_PLAN,
      expected: true,
    },
    {
      name: "a row named like the provider but belonging to another provider does not count",
      profiles: () => ({ [`${OAUTH_PLAN()}:borrowed-id`]: OAUTH(PER_TOKEN()) }),
      provider: OAUTH_PLAN,
      expected: false,
    },
    {
      name: "provider ids are matched case- and whitespace-insensitively",
      profiles: () => ({ [`${OAUTH_PLAN()}:frank`]: { type: "OAuth", provider: ` ${OAUTH_PLAN().toUpperCase()} ` } }),
      provider: () => OAUTH_PLAN().toUpperCase(),
      expected: true,
    },
    {
      name: "a per-token provider is never subscription-served, OAuth or not",
      profiles: () => ({ [`${PER_TOKEN()}:default`]: OAUTH(PER_TOKEN()) }),
      provider: PER_TOKEN,
      expected: false,
    },
  ])("$name", ({ profiles, provider, expected }) => {
    writeStore(profiles());
    expect(isSubscriptionServed(provider())).toBe(expected);
  });

  it('classifies an "always" provider without consulting the store at all', () => {
    expect(isSubscriptionServed(ALWAYS())).toBe(true);
    expect(vi.mocked(resolveAuthStorePathForDisplay)).not.toHaveBeenCalled();
  });

  it("counts an account the operator marked on a plan, for a provider with the switch", () => {
    writeStore({
      [`${SWITCH()}:metered`]: { ...API_KEY(SWITCH()), metadata: accountPlanMetadata(false) },
      [`${SWITCH()}:flat`]: { ...API_KEY(SWITCH()), metadata: accountPlanMetadata(true) },
    });
    expect(isSubscriptionServed(SWITCH())).toBe(true);
  });

  it("does not count an unmarked account, nor a marked one on a provider without the switch", () => {
    writeStore({
      [`${SWITCH()}:metered`]: { ...API_KEY(SWITCH()), metadata: accountPlanMetadata(false) },
      [`${PER_TOKEN()}:flat`]: { ...API_KEY(PER_TOKEN()), metadata: accountPlanMetadata(true) },
    });
    expect(isSubscriptionServed(SWITCH())).toBe(false);
    expect(isSubscriptionServed(PER_TOKEN())).toBe(false);
  });

  it('leaves an "oauth" provider unclassified when the store cannot be read', () => {
    // Unreadable state must read as "not proven", never throw.
    expect(isSubscriptionServed(OAUTH_PLAN())).toBe(false);
  });

  it("survives a malformed store without throwing", () => {
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-billing-"));
    const storePath = path.join(storeDir, "auth-profiles.json");
    fs.writeFileSync(storePath, "{not json");
    vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
    expect(isSubscriptionServed(OAUTH_PLAN())).toBe(false);
  });

  // Added by chunk 11 before the move: the two claims the module's header makes
  // that nothing here held.

  it("is unaffected by AVAILABILITY: a disabled or cooled account still proves the plan", () => {
    // The header states this as a separate axis, and it is the one that would
    // reintroduce #524 from the other direction: an operator who switches an
    // account off for the afternoon has not stopped paying for the plan, and a
    // routing decision that says otherwise sends the turn to a per-token model.
    writeStore({
      [`${OAUTH_PLAN()}:frank`]: {
        ...OAUTH(OAUTH_PLAN()),
        disabled: true,
        cooldownUntil: "2099-01-01T00:00:00.000Z",
      },
    });
    expect(isSubscriptionServed(OAUTH_PLAN())).toBe(true);
  });

  it.each([
    ["a profiles value that is not an object", () => ({ version: 1, profiles: [] })],
    ["no profiles key at all", () => ({ version: 1 })],
    ["a null credential", () => ({ version: 1, profiles: { [`${OAUTH_PLAN()}:default`]: null } })],
    ["a scalar credential", () => ({ version: 1, profiles: { [`${OAUTH_PLAN()}:default`]: "oauth" } })],
  ])("reads %s as unclassified rather than throwing", (_label, document) => {
    // A malformed STORE was covered; a well-formed store with malformed
    // CONTENTS was not, and the loop walks `Object.entries` of whatever it
    // finds. Each of these reaches a different guard.
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-billing-"));
    const storePath = path.join(storeDir, "auth-profiles.json");
    fs.writeFileSync(storePath, JSON.stringify(document()));
    vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
    expect(() => isSubscriptionServed(OAUTH_PLAN())).not.toThrow();
    expect(isSubscriptionServed(OAUTH_PLAN())).toBe(false);
  });
});

describe("isSubscriptionServedByStore: the same answer from the auth store already in memory", () => {
  useFixtureCatalogue();

  // Every store shape the suite above classifies, and the providers each way the catalogue answers.
  const shapes = (): Array<Record<string, unknown>> => [
    { [`${OAUTH_PLAN()}:frank`]: OAUTH(OAUTH_PLAN()) },
    { [`${OAUTH_PLAN()}:default`]: API_KEY(OAUTH_PLAN()), [`${OAUTH_PLAN()}:frank`]: OAUTH(OAUTH_PLAN()) },
    { [`${OAUTH_PLAN()}:setup`]: { type: "token", provider: OAUTH_PLAN(), token: "t" } },
    { [`${OAUTH_PLAN()}:default`]: API_KEY(OAUTH_PLAN()) },
    { [`${OAUTH_PLAN()}:legacy`]: { type: "oauth", access: "x" } },
    { [`${OAUTH_PLAN()}:borrowed-id`]: OAUTH(PER_TOKEN()) },
    { [`${OAUTH_PLAN()}:frank`]: { type: "OAuth", provider: ` ${OAUTH_PLAN().toUpperCase()} ` } },
    { [`${PER_TOKEN()}:default`]: OAUTH(PER_TOKEN()) },
    { [`${SWITCH()}:flat`]: { ...API_KEY(SWITCH()), metadata: accountPlanMetadata(true) } },
    { [`${SWITCH()}:metered`]: { ...API_KEY(SWITCH()), metadata: accountPlanMetadata(false) } },
    { [`${PER_TOKEN()}:flat`]: { ...API_KEY(PER_TOKEN()), metadata: accountPlanMetadata(true) } },
    { [`${OAUTH_PLAN()}:frank`]: { ...OAUTH(OAUTH_PLAN()), disabled: true } },
    { [`${OAUTH_PLAN()}:default`]: null },
    {},
  ];

  it("agrees with the file-reading predicate on every store shape and provider it classifies", () => {
    for (const profiles of shapes()) {
      writeStore(profiles);
      for (const provider of [OAUTH_PLAN(), OAUTH_PLAN().toUpperCase(), ALWAYS(), SWITCH(), PER_TOKEN()]) {
        expect(isSubscriptionServedByStore(provider, { profiles }), JSON.stringify({ provider, profiles })).toBe(
          isSubscriptionServed(provider),
        );
      }
    }
  });

  it("reads no file: it answers from the store it is handed, or none", () => {
    vi.mocked(resolveAuthStorePathForDisplay).mockClear();
    expect(
      isSubscriptionServedByStore(OAUTH_PLAN(), { profiles: { [`${OAUTH_PLAN()}:frank`]: OAUTH(OAUTH_PLAN()) } }),
    ).toBe(true);
    expect(isSubscriptionServedByStore(OAUTH_PLAN(), undefined)).toBe(false);
    expect(isSubscriptionServedByStore(ALWAYS(), undefined)).toBe(true);
    expect(vi.mocked(resolveAuthStorePathForDisplay)).not.toHaveBeenCalled();
  });
});

describe("a provider on a plan unless declined, from the file and from the store in hand", () => {
  useFixtureCatalogue();
  const provider = () => fixtureModel("declinable-default").provider;
  const account = (plan: "on" | "off" | undefined) => ({
    type: "api_key",
    provider: provider(),
    ...(plan ? { metadata: { accountPlan: plan } } : {}),
  });

  it("is plan-billed with no stored account (an env key), and with any account not declined", () => {
    expect(isSubscriptionServed(provider())).toBe(true);
    expect(isSubscriptionServedByStore(provider(), undefined)).toBe(true);
    for (const profiles of [
      { [`${provider()}:a`]: account(undefined) },
      { [`${provider()}:a`]: account("on") },
      { [`${provider()}:a`]: account("off"), [`${provider()}:b`]: account(undefined) },
    ]) {
      writeStore(profiles);
      expect(isSubscriptionServed(provider())).toBe(true);
      expect(isSubscriptionServedByStore(provider(), { profiles })).toBe(true);
    }
  });

  it("is per token once every stored account declined the plan", () => {
    const profiles = { [`${provider()}:a`]: account("off"), [`${provider()}:b`]: account("off") };
    writeStore(profiles);
    expect(isSubscriptionServed(provider())).toBe(false);
    expect(isSubscriptionServedByStore(provider(), { profiles })).toBe(false);
  });
});

describe("accountKindServed: the provider's account kind, the same answer as isSubscriptionServed", () => {
  useFixtureCatalogue();
  const DECLINABLE = () => fixtureModel("declinable-default").provider;
  const INCLUDED = "player-one-fixture-l18";
  const declinable = (plan: "on" | "off" | undefined) => ({
    type: "api_key",
    provider: DECLINABLE(),
    ...(plan ? { metadata: { accountPlan: plan } } : {}),
  });

  const shapes = (): Array<Record<string, unknown>> => [
    {},
    { [`${OAUTH_PLAN()}:frank`]: OAUTH(OAUTH_PLAN()) },
    { [`${OAUTH_PLAN()}:default`]: API_KEY(OAUTH_PLAN()), [`${OAUTH_PLAN()}:frank`]: OAUTH(OAUTH_PLAN()) },
    { [`${OAUTH_PLAN()}:setup`]: { type: "token", provider: OAUTH_PLAN(), token: "t" } },
    { [`${OAUTH_PLAN()}:default`]: API_KEY(OAUTH_PLAN()) },
    { [`${OAUTH_PLAN()}:legacy`]: { type: "oauth", access: "x" } },
    { [`${OAUTH_PLAN()}:borrowed-id`]: OAUTH(PER_TOKEN()) },
    { [`${OAUTH_PLAN()}:frank`]: { type: "OAuth", provider: ` ${OAUTH_PLAN().toUpperCase()} ` } },
    { [`${PER_TOKEN()}:default`]: OAUTH(PER_TOKEN()) },
    { [`${SWITCH()}:flat`]: { ...API_KEY(SWITCH()), metadata: accountPlanMetadata(true) } },
    { [`${SWITCH()}:metered`]: { ...API_KEY(SWITCH()), metadata: accountPlanMetadata(false) } },
    { [`${DECLINABLE()}:a`]: declinable("off"), [`${DECLINABLE()}:b`]: declinable(undefined) },
    { [`${DECLINABLE()}:a`]: declinable("off"), [`${DECLINABLE()}:b`]: declinable("off") },
    { [`${OAUTH_PLAN()}:frank`]: { ...OAUTH(OAUTH_PLAN()), disabled: true } },
  ];

  it("is Subscription exactly where isSubscriptionServed is true, and API elsewhere, on every store shape", () => {
    for (const profiles of shapes()) {
      writeStore(profiles);
      for (const provider of [
        OAUTH_PLAN(),
        OAUTH_PLAN().toUpperCase(),
        ALWAYS(),
        SWITCH(),
        PER_TOKEN(),
        DECLINABLE(),
      ]) {
        expect(accountKindServed(provider), JSON.stringify({ provider, profiles })).toBe(
          isSubscriptionServed(provider) ? "subscription" : "api",
        );
      }
    }
  });

  it("is a Subscription for a named sign-in beside an API key (#524), and API for the key alone", () => {
    writeStore({
      [`${OAUTH_PLAN()}:default`]: API_KEY(OAUTH_PLAN()),
      [`${OAUTH_PLAN()}:frank`]: OAUTH(OAUTH_PLAN()),
    });
    expect(accountKindServed(OAUTH_PLAN())).toBe("subscription");
    writeStore({ [`${OAUTH_PLAN()}:default`]: API_KEY(OAUTH_PLAN()) });
    expect(accountKindServed(OAUTH_PLAN())).toBe("api");
  });

  it("is Included for the platform's own provider, and reads no store for a provider billed one way", () => {
    vi.mocked(resolveAuthStorePathForDisplay).mockClear();
    expect(accountKindServed(INCLUDED)).toBe("included");
    expect(accountKindServed(ALWAYS())).toBe("subscription");
    expect(accountKindServed(PER_TOKEN())).toBe("api");
    expect(vi.mocked(resolveAuthStorePathForDisplay)).not.toHaveBeenCalled();
  });

  it("gives one pinned account its own kind: API for the API key beside a sign-in, nothing for an unknown profile", () => {
    writeStore({
      [`${OAUTH_PLAN()}:work`]: API_KEY(OAUTH_PLAN()),
      [`${OAUTH_PLAN()}:max`]: OAUTH(OAUTH_PLAN()),
      [`${PER_TOKEN()}:other`]: OAUTH(PER_TOKEN()),
    });
    expect(accountKindServed(OAUTH_PLAN())).toBe("subscription");
    expect(accountKindOfProfile(OAUTH_PLAN(), `${OAUTH_PLAN()}:work`)).toBe("api");
    expect(accountKindOfProfile(OAUTH_PLAN(), `${OAUTH_PLAN()}:max`)).toBe("subscription");
    expect(accountKindOfProfile(OAUTH_PLAN(), `${OAUTH_PLAN()}:gone`)).toBeUndefined();
    // Another provider's account is not this provider's.
    expect(accountKindOfProfile(OAUTH_PLAN(), `${PER_TOKEN()}:other`)).toBeUndefined();
  });

  it("calls a provider the catalogue has no file for API when its accounts are API keys, and says nothing else", () => {
    writeStore({ "self-hosted-endpoint:default": API_KEY("self-hosted-endpoint") });
    expect(accountKindServed("self-hosted-endpoint")).toBe("api");
    expect(accountKindOfProfile("self-hosted-endpoint", "self-hosted-endpoint:default")).toBe("api");
    // Never a subscription without a file, so the fallback walk reads no store for it.
    expect(isSubscriptionServed("self-hosted-endpoint")).toBe(false);

    writeStore({ "self-hosted-endpoint:frank": OAUTH("self-hosted-endpoint") });
    expect(accountKindServed("self-hosted-endpoint")).toBeUndefined();
    expect(accountKindOfProfile("self-hosted-endpoint", "self-hosted-endpoint:frank")).toBeUndefined();

    // Nothing stored (an env key): nothing says what it is.
    writeStore({});
    expect(accountKindServed("self-hosted-endpoint")).toBeUndefined();
  });

  it("names the kind in the words every surface shows", () => {
    expect(accountField("api")).toEqual({ account: "API" });
    expect(accountField("subscription")).toEqual({ account: "Subscription" });
    expect(accountField("included")).toEqual({ account: "Included" });
    expect(accountField(undefined)).toEqual({});
  });

  it("keeps existing billingPhraseServingKind behavior unchanged for multi-account paid-extra and marker-key profiles (P2-2)", () => {
    // Two OAuth sign-ins where one draws paid extra stays "plan_can_cost_extra", not "in_your_plan".
    writeStore({
      [`${ALWAYS()}:clean`]: OAUTH(ALWAYS()),
      [`${ALWAYS()}:extra`]: {
        ...OAUTH(ALWAYS()),
        metadata: { [PAID_EXTRA_METADATA_KEY]: "on" },
      },
    });
    expect(billingPhraseServingKind(ALWAYS(), "chat")).toBe("plan_can_cost_extra");

    // Non-secret marker keys (env var name, aws-sdk, gcp-vertex) remain pay_per_use, never free.
    writeStore({
      [`${PER_TOKEN()}:env`]: { type: "api_key", provider: PER_TOKEN(), key: "OPENAI_API_KEY" },
    });
    expect(billingPhraseServingKind(PER_TOKEN(), "chat")).toBe("pay_per_use");

    writeStore({
      "custom-aws:default": { type: "api_key", provider: "custom-aws", key: AWS_SDK_CREDENTIALS_MARKER },
      "custom-gcp:default": { type: "api_key", provider: "custom-gcp", key: GCP_VERTEX_CREDENTIALS_MARKER },
    });
    expect(billingPhraseServingKind("custom-aws", "chat")).toBe("pay_per_use");
    expect(billingPhraseServingKind("custom-gcp", "chat")).toBe("pay_per_use");
  });

  // T-01ba3cb8b672: the chat's model chip says "Pay per use" from this phrase (models.get), so it follows the
  // ACCOUNT's billing, never the provider type: an operator's Free or Flat rate on a connection, or a catalogue
  // provider's account marked on a plan, reads as not billing.
  it("follows the account's own billing setting, not the provider type", () => {
    const writeWith = (extra: Record<string, unknown>, profiles: Record<string, unknown>) => {
      storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-billing-"));
      const storePath = path.join(storeDir, "auth-profiles.json");
      fs.writeFileSync(storePath, JSON.stringify({ version: 1, profiles, ...extra }));
      vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
    };
    const router = { "my-router:default": API_KEY("my-router") };
    const set = (mode: string) => ({
      ownerBilling: { "my-router:default": { default: { mode, by: "operator", at: "2026-12-01T00:00:00.000Z" } } },
    });

    writeWith({}, router);
    expect(billingPhraseServingKind("my-router", "chat")).toBe("pay_per_use");
    writeWith(set("free"), router);
    expect(billingPhraseServingKind("my-router", "chat")).toBe("free");
    writeWith(set("flat_rate"), router);
    expect(["in_your_plan", "included"]).toContain(billingPhraseServingKind("my-router", "chat"));
    writeWith(set("pay_per_use"), router);
    expect(billingPhraseServingKind("my-router", "chat")).toBe("pay_per_use");

    // A catalogue provider with the "on a plan" switch: the account's own mark decides.
    writeWith({}, { [`${SWITCH()}:flat`]: { ...API_KEY(SWITCH()), metadata: accountPlanMetadata(true) } });
    expect(billingPhraseServingKind(SWITCH(), "chat")).toBe("in_your_plan");
    writeWith({}, { [`${SWITCH()}:metered`]: { ...API_KEY(SWITCH()), metadata: accountPlanMetadata(false) } });
    expect(billingPhraseServingKind(SWITCH(), "chat")).toBe("pay_per_use");
  });
});

// T-cbf778d4a8f4: the provider's phrase reads a provider with a plan sign-in AND a pay-per-use key as in-plan, so the
// chip's note asks the account a turn runs on. One account's phrase follows that account alone.
describe("billingPhraseOfAccount: one account's phrase, not the provider's", () => {
  useFixtureCatalogue();

  const writeFull = (store: Record<string, unknown>) => {
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "model-billing-"));
    const storePath = path.join(storeDir, "auth-profiles.json");
    fs.writeFileSync(storePath, JSON.stringify({ version: 1, ...store }));
    vi.mocked(resolveAuthStorePathForDisplay).mockReturnValue(storePath);
  };

  it("a plan sign-in and a key on one provider: the key's account bills, the sign-in's does not", () => {
    writeStore({
      [`${OAUTH_PLAN()}:max`]: OAUTH(OAUTH_PLAN()),
      [`${OAUTH_PLAN()}:key`]: API_KEY(OAUTH_PLAN()),
    });
    // The gap: the provider reads as in-plan.
    expect(billingPhraseServingKind(OAUTH_PLAN(), "chat")).toBe("in_your_plan");
    expect(billingPhraseOfAccount(OAUTH_PLAN(), `${OAUTH_PLAN()}:max`)).toBe("in_your_plan");
    expect(billingPhraseOfAccount(OAUTH_PLAN(), `${OAUTH_PLAN()}:key`)).toBe("pay_per_use");
    // The id is matched as stored, trimmed; another provider's or a missing account is not this provider's.
    expect(billingPhraseOfAccount(OAUTH_PLAN(), ` ${OAUTH_PLAN()}:key `)).toBe("pay_per_use");
    expect(billingPhraseOfAccount(PER_TOKEN(), `${OAUTH_PLAN()}:key`)).toBeUndefined();
    expect(billingPhraseOfAccount(OAUTH_PLAN(), `${OAUTH_PLAN()}:gone`)).toBeUndefined();
  });

  it("an always-plan provider's account, and an account marked on a plan, read as the plan", () => {
    writeStore({
      [`${ALWAYS()}:default`]: API_KEY(ALWAYS()),
      [`${SWITCH()}:flat`]: { ...API_KEY(SWITCH()), metadata: accountPlanMetadata(true) },
      [`${SWITCH()}:metered`]: { ...API_KEY(SWITCH()), metadata: accountPlanMetadata(false) },
    });
    expect(billingPhraseOfAccount(ALWAYS(), `${ALWAYS()}:default`)).toBe("in_your_plan");
    expect(billingPhraseOfAccount(SWITCH(), `${SWITCH()}:flat`)).toBe("in_your_plan");
    expect(billingPhraseOfAccount(SWITCH(), `${SWITCH()}:metered`)).toBe("pay_per_use");
  });

  it("a plan account that draws paid extra usage can cost extra", () => {
    writeStore({
      [`${OAUTH_PLAN()}:max`]: { ...OAUTH(OAUTH_PLAN()), metadata: { [PAID_EXTRA_METADATA_KEY]: "on" } },
    });
    expect(billingPhraseOfAccount(OAUTH_PLAN(), `${OAUTH_PLAN()}:max`)).toBe("plan_can_cost_extra");
  });

  it("a router connection: each account's own setting, per model, decides", () => {
    const at = "2026-12-01T00:00:00.000Z";
    writeFull({
      profiles: { "my-router:plan": API_KEY("my-router"), "my-router:metered": API_KEY("my-router") },
      ownerBilling: {
        "my-router:plan": {
          default: { mode: "flat_rate", by: "operator", at },
          models: { "paid-model": { mode: "pay_per_use", by: "operator", at } },
        },
      },
    });
    // The provider reads the one explicit setting; the account without one still bills.
    expect(billingPhraseServingKind("my-router", "chat")).toBe("in_your_plan");
    expect(billingPhraseOfAccount("my-router", "my-router:plan")).toBe("in_your_plan");
    expect(billingPhraseOfAccount("my-router", "my-router:plan", "paid-model")).toBe("pay_per_use");
    expect(billingPhraseOfAccount("my-router", "my-router:metered")).toBe("pay_per_use");
  });

  it("storedAccountProvider names an account's provider: its own field, else its id's prefix", () => {
    writeStore({
      [`${OAUTH_PLAN()}:max`]: OAUTH(OAUTH_PLAN()),
      "legacy-prefix:old": { type: "oauth", access: "x" },
      "no-colon": { type: "oauth", access: "x" },
      [`${OAUTH_PLAN()}:key`]: API_KEY(OAUTH_PLAN()),
    });
    expect(storedAccountProvider(` ${OAUTH_PLAN()}:max `)).toBe(OAUTH_PLAN().toLowerCase());
    expect(storedAccountProvider("legacy-prefix:old")).toBe("legacy-prefix");
    // Review-748 P3-1: an id with no provider and no colon names no provider, never itself.
    expect(storedAccountProvider("no-colon")).toBeUndefined();
    expect(storedAccountProvider("absent:x")).toBeUndefined();
    expect(storedAccountProvider("")).toBeUndefined();
    expect(storedAccountIdsOf(OAUTH_PLAN())).toEqual([`${OAUTH_PLAN()}:max`, `${OAUTH_PLAN()}:key`]);
  });
});
