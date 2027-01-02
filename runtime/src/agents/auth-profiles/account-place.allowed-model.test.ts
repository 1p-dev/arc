/**
 * A kind's page and the Accounts page never disagree (Frank, 2026-11-16: Jev listed as used automatically for
 * Decisions while TypeSafe's account was not placed for Decisions). Allowing a model for a kind places the account it
 * bills for that kind too; an account already on for the kind is left as it is, and so is a fixture provider. The
 * other direction, an account switched off for a kind taking the models allowed from it along, is
 * `placeAccountForKind`'s own (account-place.ts).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoutableKind } from "../../canon/account-routability.js";
import { accountConsentedForHarnessPool } from "../../gateway/harness-pool/effective-pool.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { billingPhraseServingKind } from "../model-billing.js";
import {
  AccountWaitsForAnswerError,
  allowModelOnAccounts,
  ModelBillingChangedError,
  NamedAccountsChangedError,
  placeAccountForAllowedModel,
  placeAccountForKind,
  setAccountPlace,
} from "./account-place.js";
import { accountUseSubject } from "./account-use-refusal.js";
import { hasRoomForModelYes } from "./account-yes.js";
import { accountGoesOnWithModel } from "./allowed-model-account.js";
import { setModelOwnerBilling } from "./owner-billing.js";
import {
  accountUsedFor,
  everyUseWaits,
  isPlaceStepOpen,
  modelWaitsForYes,
  partitionRoutableProfiles,
  providerRoutability,
  readAccountPlace,
  readAccountYes,
  storedAccountPlace,
} from "./routability.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore, saveAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";

let dir = "";
function seed(places: Record<string, Record<string, string>>, order?: Record<string, string[]>) {
  const store = {
    version: 1,
    profiles: {
      "xai:api-key": { type: "api_key", provider: "xai", key: "fixture-a" }, // secret-scan-ok: inert fixture
      "brave:default": { type: "api_key", provider: "brave", key: "fixture-b" }, // secret-scan-ok: inert fixture
      "elevenlabs:default": { type: "api_key", provider: "elevenlabs", key: "fixture-c" }, // secret-scan-ok: inert fixture
      "elevenlabs:second": { type: "api_key", provider: "elevenlabs", key: "fixture-d" }, // secret-scan-ok: inert fixture
      "typesafe:default": { type: "api_key", provider: "typesafe", key: "fixture-e" }, // secret-scan-ok: inert fixture
    },
    accountKindPlaces: Object.fromEntries(Object.entries(places).map(([id, kinds]) => [id, { places: kinds }])),
    ...(order ? { order } : {}),
  };
  fs.writeFileSync(path.join(dir, "auth-profiles.json"), JSON.stringify(store));
  clearRuntimeAuthProfileStoreSnapshots();
}
const place = (profileId: string, kind: RoutableKind) =>
  readAccountPlace(ensureAuthProfileStore(dir, { allowKeychainPrompt: false }), profileId, kind);

const savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
beforeEach(() => {
  // Each test's store in a folder of its own, not the one store of the process.
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "allowed-model-"));
});
afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  if (savedSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = savedSingleStore;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("allowing a model places the account it bills for the kind", () => {
  it.each([
    { kind: "image-generation" as const, provider: "xai", profileId: "xai:api-key" },
    { kind: "web-search" as const, provider: "brave", profileId: "brave:default" },
    { kind: "judgement" as const, provider: "typesafe", profileId: "typesafe:default" },
  ])("$kind: an account not placed for it is placed", async ({ kind, provider, profileId }) => {
    seed({ [profileId]: { [kind]: "not_routable" } });
    expect(
      await placeAccountForAllowedModel({ provider, kind, rowPhrase: "pay_per_use", via: "page", agentDir: dir }),
    ).toBe(profileId);
    expect(place(profileId, kind)).toBe("routable");
  });

  it("transcription: places the provider's first account in the account order, and only that one", async () => {
    seed(
      {
        "elevenlabs:default": { transcription: "not_routable" },
        "elevenlabs:second": { transcription: "not_routable" },
      },
      { elevenlabs: ["elevenlabs:second", "elevenlabs:default"] },
    );
    expect(
      await placeAccountForAllowedModel({
        provider: "elevenlabs",
        kind: "transcription",
        rowPhrase: "pay_per_use",
        via: "page",
        agentDir: dir,
      }),
    ).toBe("elevenlabs:second");
    expect(place("elevenlabs:second", "transcription")).toBe("routable");
    expect(place("elevenlabs:default", "transcription")).toBe("not_routable");
  });

  it("a cloud model of a local Ollama: the allow records a yes for exactly that model", async () => {
    const store = {
      version: 1,
      profiles: { "ollama:default": { type: "api_key", provider: "ollama", key: "ollama-local" } },
      accountPlace: { "ollama:default": "routable" },
      accountYesSince: 1_700_000_000_000,
    };
    fs.writeFileSync(path.join(dir, "auth-profiles.json"), JSON.stringify(store));
    clearRuntimeAuthProfileStoreSnapshots();
    const read = (modelId: string) =>
      readAccountPlace(
        ensureAuthProfileStore(dir, { allowKeychainPrompt: false }),
        "ollama:default",
        "chat",
        modelId,
        "ollama",
      );
    const allow = (modelId: string, rowPhrase: "free" | "pay_per_use", commit?: () => void) =>
      placeAccountForAllowedModel({
        provider: "ollama",
        kind: "chat",
        modelId,
        rowPhrase,
        via: "page",
        // The page names the account it asked about, for a model that bills.
        ...(rowPhrase === "pay_per_use" ? { named: [{ profileId: "ollama:default" }] } : {}),
        agentDir: dir,
        ...(commit ? { commit } : {}),
      });

    expect(read("example-large:cloud")).toBe("not_routable");
    // A local model is on already, so allowing one writes nothing and lifts no hold.
    expect(await allow("llama3.2:3b", "free")).toBeUndefined();
    expect(read("example-large:cloud")).toBe("not_routable");

    expect(await allow("example-large:cloud", "pay_per_use")).toBe("ollama:default");
    expect(read("example-large:cloud")).toBe("routable");
    expect(read("llama3.2:3b")).toBe("routable");
    expect(read("another-large:cloud")).toBe("not_routable");
    const stored = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
    expect(readAccountYes(stored, "ollama:default", "chat")).toBeUndefined();
    expect(stored.ownerBilling?.["ollama:default"]?.models).toEqual({
      "example-large:cloud": expect.objectContaining({
        mode: "pay_per_use",
        yes: { chat: { at: expect.any(Number), via: "page" } },
      }),
    });

    // Switched off for the use, the account takes the model's yes with it.
    for (const next of ["not_routable", "routable"] as const) {
      await setAccountPlace({ profileId: "ollama:default", place: next, yes: { via: "page" }, agentDir: dir });
    }
    expect(read("llama3.2:3b")).toBe("routable");
    expect(read("example-large:cloud")).toBe("not_routable");

    // An allow that can't be saved leaves nothing of the model behind.
    await expect(
      allow("another-large:cloud", "pay_per_use", () => {
        throw new Error("switch write failed");
      }),
    ).rejects.toThrow("switch write failed");
    expect(read("another-large:cloud")).toBe("not_routable");
    expect(
      ensureAuthProfileStore(dir, { allowKeychainPrompt: false }).ownerBilling?.["ollama:default"]?.models,
    ).not.toHaveProperty(["another-large:cloud"]);
  });

  it("a yes the account already has for what bills there covers all its cloud models until the use is switched off", async () => {
    const ID = "ollama:default";
    const CLOUD = ["example-large:cloud", "another-large:cloud"];
    const at = 1_700_000_000_000;
    writeStore({
      version: 1,
      profiles: { [ID]: { type: "api_key", provider: "ollama", key: "ollama-local" } },
      accountPlace: { [ID]: "routable" },
      accountYesSince: at,
      accountYes: { [ID]: { chat: { by: "operator", at, via: "page", phrase: "pay_per_use" } } },
    });
    const read = () => ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
    const places = () => CLOUD.map((modelId) => readAccountPlace(read(), ID, "chat", modelId, "ollama"));
    const waiting = () => CLOUD.filter((modelId) => modelWaitsForYes(read(), ID, "chat", modelId, "ollama"));
    expect(places()).toEqual(["routable", "routable"]);
    expect(waiting()).toEqual([]);

    // Allowing one of them narrows nothing: the other goes on without a question.
    const allow = { provider: "ollama", kind: "chat", rowPhrase: "pay_per_use", via: "page", agentDir: dir } as const;
    expect(await placeAccountForAllowedModel({ ...allow, modelId: CLOUD[0] })).toBeUndefined();
    expect(readAccountYes(read(), ID, "chat")?.phrase).toBe("pay_per_use");
    expect(places()).toEqual(["routable", "routable"]);

    // The operator's own switch ends it. From then on each model has a yes of its own.
    for (const next of ["not_routable", "routable"] as const) {
      await setAccountPlace({ profileId: ID, place: next, yes: { via: "page" }, agentDir: dir });
    }
    expect(places()).toEqual(["not_routable", "not_routable"]);
    expect(waiting()).toEqual(CLOUD);
    // Not from a page that asked about no account: nothing is written.
    await expect(placeAccountForAllowedModel({ ...allow, modelId: CLOUD[0] })).rejects.toThrow("no account was asked");
    expect(waiting()).toEqual(CLOUD);
    const named = [{ profileId: ID }];
    expect(await placeAccountForAllowedModel({ ...allow, modelId: CLOUD[0], named })).toBe(ID);
    expect(places()).toEqual(["routable", "not_routable"]);

    // The yes is kept on the model's billing setting: clearing that makes the model wait again.
    await setModelOwnerBilling({ profileId: ID, modelId: CLOUD[0], mode: null, agentDir: dir });
    clearRuntimeAuthProfileStoreSnapshots();
    expect(places()).toEqual(["not_routable", "not_routable"]);
  });

  it("writes nothing when an account of the provider is already on for the kind", async () => {
    seed({
      "elevenlabs:default": { transcription: "routable" },
      "elevenlabs:second": { transcription: "not_routable" },
    });
    expect(
      await placeAccountForAllowedModel({
        provider: "elevenlabs",
        kind: "transcription",
        rowPhrase: "pay_per_use",
        via: "page",
        agentDir: dir,
      }),
    ).toBeUndefined();
    expect(place("elevenlabs:second", "transcription")).toBe("not_routable");
  });

  it("leaves a provider with no account, and a fixture provider, alone", async () => {
    seed({});
    expect(
      await placeAccountForAllowedModel({
        provider: "openai",
        kind: "transcription",
        rowPhrase: "pay_per_use",
        via: "page",
        agentDir: dir,
      }),
    ).toBeUndefined();
    expect(
      await placeAccountForAllowedModel({
        provider: "player-one-test-harness",
        kind: "chat",
        rowPhrase: "free",
        via: "page",
        agentDir: dir,
      }),
    ).toBeUndefined();
  });
});

const HOUR = 60 * 60 * 1000;

describe("allowing a model a local Ollama passes on to Ollama Cloud, on an account that is on for the kind", () => {
  const ROUTER = "ollama:default";
  const seedRouter = (yes?: object) =>
    writeStore({
      version: 1,
      accountYesSince: Date.now() - HOUR,
      profiles: { [ROUTER]: { type: "api_key", provider: "ollama", key: "ollama-local" } }, // secret-scan-ok
      accountPlace: { [ROUTER]: "routable" },
      accountYes: { [ROUTER]: { chat: { by: "operator", at: 1, via: "page", phrase: "in_your_plan" } } },
      ownerBilling: {
        [ROUTER]: {
          default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00.000Z" },
          models: { "paid:cloud": { mode: "pay_per_use", by: "operator", at: "2026-12-01T00:00:00.000Z", ...yes } },
        },
      },
    } as AuthProfileStore);
  const NAMED = [{ profileId: ROUTER, setAt: "2026-12-01T00:00:00.000Z" }];
  const allow = (commit?: () => void, named: typeof NAMED | undefined = NAMED) =>
    placeAccountForAllowedModel({
      provider: "ollama",
      kind: "chat",
      modelId: "paid:cloud",
      rowPhrase: "pay_per_use",
      via: "model-allow",
      named,
      agentDir: dir,
      ...(commit ? { commit } : {}),
    });
  const paidPlace = () =>
    readAccountPlace(
      ensureAuthProfileStore(dir, { allowKeychainPrompt: false }),
      ROUTER,
      "chat",
      "paid:cloud",
      "ollama",
    );

  it("records the yes for that model and use, and leaves the account's own as it was", async () => {
    seedRouter();
    expect(paidPlace()).toBe("not_routable");
    expect(await allow()).toBe(ROUTER);
    expect(paidPlace()).toBe("routable");
    const store = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
    expect(store.ownerBilling?.[ROUTER]?.models?.["paid:cloud"]?.yes).toEqual({
      chat: { at: expect.any(Number), via: "model-allow" },
    });
    expect(readAccountYes(store, ROUTER, "chat")?.phrase).toBe("in_your_plan");
  });

  it("records none from a card on an account it did not name, or whose model billing was set again", async () => {
    seedRouter();
    await allow(undefined, []);
    expect(paidPlace()).toBe("not_routable");
    await expect(allow(undefined, [{ profileId: ROUTER, setAt: "2026-11-01T00:00:00.000Z" }])).rejects.toThrow(
      ModelBillingChangedError,
    );
    expect(paidPlace()).toBe("not_routable");
  });

  it("switches on no other account when the one the card named is no longer used in Arc", async () => {
    const at = "2026-12-01T00:00:00.000Z";
    const other = "ollama:second";
    const paid = {
      default: { mode: "flat_rate", by: "operator", at },
      models: { "paid:cloud": { mode: "pay_per_use", by: "operator", at } },
    };
    writeStore({
      version: 1,
      accountYesSince: Date.now() - HOUR,
      profiles: {
        [ROUTER]: { type: "api_key", provider: "ollama", key: "ollama-local" }, // secret-scan-ok
        [other]: { type: "api_key", provider: "ollama", key: "ollama-local" }, // secret-scan-ok
      },
      accountPlace: { [ROUTER]: "not_routable", [other]: "not_routable" },
      arcUse: { [ROUTER]: { allowed: false, by: "operator", at } },
      ownerBilling: { [ROUTER]: paid, [other]: { default: { mode: "pay_per_use", by: "operator", at } } },
    } as AuthProfileStore);
    await expect(allow()).rejects.toThrow(NamedAccountsChangedError);
    expect(place(other, "chat")).toBe("not_routable");

    // Nor is the model allowed when another account is on in its place.
    const commit = vi.fn();
    await setAccountPlace({ profileId: other, place: "routable", yes: { via: "page" }, agentDir: dir });
    await expect(allow(commit)).rejects.toThrow(NamedAccountsChangedError);
    expect(commit).not.toHaveBeenCalled();
  });

  it("allows nothing when the only account, which the card named, is no longer used in Arc", async () => {
    const at = "2026-12-01T00:00:00.000Z";
    writeStore({
      version: 1,
      accountYesSince: Date.now() - HOUR,
      profiles: {
        [ROUTER]: { type: "api_key", provider: "ollama", key: "ollama-local" }, // secret-scan-ok
      },
      accountPlace: { [ROUTER]: "routable" },
      arcUse: { [ROUTER]: { allowed: false, by: "operator", at } },
      ownerBilling: {
        [ROUTER]: {
          default: { mode: "flat_rate", by: "operator", at },
          models: { "paid:cloud": { mode: "pay_per_use", by: "operator", at } },
        },
      },
    } as AuthProfileStore);
    const commit = vi.fn();
    await expect(allow(commit)).rejects.toThrow(NamedAccountsChangedError);
    expect(commit).not.toHaveBeenCalled();
  });

  it("writes nothing when the account has no room for one more model's billing, and says so", async () => {
    const ID = "ollama:default";
    const free = { mode: "free" as const, by: "operator" as const, at: "2026-12-01T00:00:00.000Z" };
    const models = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`other-${index}`, free]));
    writeStore({
      version: 1,
      accountYesSince: Date.now() - HOUR,
      profiles: { [ID]: { type: "api_key", provider: "ollama", key: "ollama-local" } },
      accountPlace: { [ID]: "routable" },
      ownerBilling: { [ID]: { models } },
    });
    const name = accountUseSubject(ensureAuthProfileStore(dir, { allowKeychainPrompt: false }), ID);
    const full = `Nothing was changed. The ${name} account already has 200 models with a billing setting of their own, and it can't hold more. In its window on the Accounts page, under “Per-model billing”, set one of them back to “Default”, then try again.`;
    const commit = vi.fn();
    const cloud = {
      provider: "ollama",
      kind: "chat",
      modelId: "example-large:cloud",
      rowPhrase: "pay_per_use",
    } as const;
    for (const via of ["page", "model-allow"] as const) {
      await expect(
        placeAccountForAllowedModel({ ...cloud, via, named: [{ profileId: ID }], commit, agentDir: dir }),
      ).rejects.toThrow(full);
    }
    // The card a coding harness raises writes through this one.
    const { provider, kind, modelId } = cloud;
    await expect(
      allowModelOnAccounts({
        accounts: [{ profileId: ID }],
        provider,
        kind,
        modelId,
        via: "model-allow",
        agentDir: dir,
      }),
    ).rejects.toThrow(full);
    expect(commit).not.toHaveBeenCalled();
    const store = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
    expect(Object.keys(store.ownerBilling?.[ID]?.models ?? {})).toHaveLength(200);
    // A model that has a setting already takes no more room.
    expect(hasRoomForModelYes(store, ID, "Other-7")).toBe(true);
  });

  it("takes the yes back when the allow could not be written", async () => {
    seedRouter();
    await expect(
      allow(() => {
        throw new Error("routing store unavailable");
      }),
    ).rejects.toThrow("routing store unavailable");
    expect(paidPlace()).toBe("not_routable");
  });

  it("loses the yes when the account is switched off for the use", async () => {
    seedRouter({ yes: { chat: { at: 1, via: "page" } } });
    expect(paidPlace()).toBe("routable");
    await setAccountPlace({ profileId: ROUTER, place: "not_routable", agentDir: dir });
    await setAccountPlace({ profileId: ROUTER, place: "routable", yes: { via: "page" }, agentDir: dir });
    expect(place(ROUTER, "chat")).toBe("routable");
    expect(paidPlace()).toBe("not_routable");
  });
});

function writeStore(store: AuthProfileStore) {
  fs.writeFileSync(path.join(dir, "auth-profiles.json"), JSON.stringify(store));
  clearRuntimeAuthProfileStoreSnapshots();
}

describe("a model set to Pay per use on an account that otherwise adds nothing to a bill", () => {
  const ROUTER = "my-router:default";
  const by = { by: "operator" as const, at: "2026-12-01T00:00:00.000Z" };
  const read = (kind: "chat" | "image-generation", places: Partial<AuthProfileStore>) =>
    readAccountPlace(
      {
        version: 1,
        accountYesSince: 1,
        profiles: { [ROUTER]: { type: "api_key", provider: "my-router", key: "fixture-router" } }, // secret-scan-ok
        ownerBilling: {
          [ROUTER]: { default: { mode: "flat_rate", ...by }, models: { paid: { mode: "pay_per_use", ...by } } },
        },
        ...places,
      },
      ROUTER,
      kind,
      "paid",
      "my-router",
    );

  it("follows the account, for each use on its own, with no yes to the model", () => {
    const chatOnly: Partial<AuthProfileStore> = {
      accountPlace: { [ROUTER]: "routable" },
      accountKindPlaces: { [ROUTER]: { places: { "image-generation": "not_routable" } } },
    };
    expect(read("chat", chatOnly)).toBe("routable");
    expect(read("image-generation", chatOnly)).toBe("not_routable");
    expect(read("chat", { accountPlace: { [ROUTER]: "not_routable" } })).toBe("not_routable");
  });

  it("waits while the last step of adding the account is open", () => {
    const open = { accountKindPlaces: { [ROUTER]: { places: {}, stepOpenAt: 1 } } };
    expect(read("chat", { accountPlace: { [ROUTER]: "routable" }, ...open })).toBe("not_routable");
  });
});

describe("allowing a model switches on the account its row describes", () => {
  it("switches on the plan sign-in and leaves an earlier pay-per-use key off when the row says In your plan", async () => {
    writeStore({
      version: 1,
      profiles: {
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "fixture-key" }, // secret-scan-ok
        "anthropic:plan": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: Date.now() + HOUR,
        },
      },
      order: { anthropic: ["anthropic:key", "anthropic:plan"] },
      accountPlace: { "anthropic:key": "not_routable", "anthropic:plan": "not_routable" },
    });

    expect(
      await placeAccountForAllowedModel({
        provider: "anthropic",
        kind: "chat",
        modelId: "claude-sonnet-4-6",
        rowPhrase: "in_your_plan",
        via: "page",
        agentDir: dir,
      }),
    ).toBe("anthropic:plan");
    expect(place("anthropic:plan", "chat")).toBe("routable");
    expect(place("anthropic:key", "chat")).toBe("not_routable");
  });

  it("switches on the paid-extra sign-in with its phrase recorded when the row says Plan, can cost extra", async () => {
    writeStore({
      version: 1,
      profiles: {
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "fixture-key" }, // secret-scan-ok
        "anthropic:plan": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: Date.now() + HOUR,
          metadata: { paidExtra: "on" },
        },
      },
      order: { anthropic: ["anthropic:key", "anthropic:plan"] },
      accountPlace: { "anthropic:key": "not_routable", "anthropic:plan": "not_routable" },
    });

    expect(
      await placeAccountForAllowedModel({
        provider: "anthropic",
        kind: "chat",
        modelId: "claude-sonnet-4-6",
        rowPhrase: "plan_can_cost_extra",
        via: "page",
        agentDir: dir,
      }),
    ).toBe("anthropic:plan");
    expect(place("anthropic:plan", "chat")).toBe("routable");
    expect(place("anthropic:key", "chat")).toBe("not_routable");
    const saved = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
    expect(saved.accountYes?.["anthropic:plan"]?.chat).toMatchObject({
      via: "page",
      phrase: "plan_can_cost_extra",
    });
  });

  it("never switches on an account off in Arc and does not count it as already on", async () => {
    writeStore({
      version: 1,
      profiles: {
        "anthropic:plan-off": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: Date.now() + HOUR,
        },
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "fixture-key" }, // secret-scan-ok
      },
      order: { anthropic: ["anthropic:plan-off", "anthropic:key"] },
      accountPlace: { "anthropic:plan-off": "routable", "anthropic:key": "not_routable" },
      arcUse: {
        "anthropic:plan-off": { allowed: false, by: "operator", at: "2026-12-07T11:51:40.000Z" },
      },
    });

    expect(
      await placeAccountForAllowedModel({
        provider: "anthropic",
        kind: "chat",
        rowPhrase: "pay_per_use",
        via: "page",
        agentDir: dir,
      }),
    ).toBe("anthropic:key");
    expect(place("anthropic:key", "chat")).toBe("routable");

    // When the only matching account is off in Arc, nothing is switched on.
    writeStore({
      version: 1,
      profiles: {
        "anthropic:plan-off": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: Date.now() + HOUR,
        },
      },
      accountPlace: { "anthropic:plan-off": "not_routable" },
      arcUse: {
        "anthropic:plan-off": { allowed: false, by: "operator", at: "2026-12-07T11:51:40.000Z" },
      },
    });
    expect(
      await placeAccountForAllowedModel({
        provider: "anthropic",
        kind: "chat",
        rowPhrase: "in_your_plan",
        via: "page",
        agentDir: dir,
      }),
    ).toBeUndefined();
    expect(place("anthropic:plan-off", "chat")).toBe("not_routable");
    // When every account of the provider is operator-disabled, allowing a model switches nothing on.
    const now = Date.now();
    writeStore({
      version: 1,
      profiles: {
        "anthropic:plan": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: now + HOUR,
          metadata: { paidExtra: "on" },
        },
      },
      operatorDisabled: {
        "anthropic:plan": { setAt: now - 1_000 },
      },
      accountPlace: { "anthropic:plan": "not_routable" },
    });
    expect(
      await placeAccountForAllowedModel({
        provider: "anthropic",
        kind: "chat",
        rowPhrase: "plan_can_cost_extra",
        via: "page",
        agentDir: dir,
      }),
    ).toBeUndefined();
    expect(place("anthropic:plan", "chat")).toBe("not_routable");
  });

  it("writes nothing when an active serving account is already on for the use, whichever way it bills", async () => {
    writeStore({
      version: 1,
      profiles: {
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "fixture-key" }, // secret-scan-ok
        "anthropic:plan": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: Date.now() + HOUR,
        },
      },
      accountPlace: { "anthropic:key": "routable", "anthropic:plan": "not_routable" },
    });

    expect(
      await placeAccountForAllowedModel({
        provider: "anthropic",
        kind: "chat",
        rowPhrase: "in_your_plan",
        via: "page",
        agentDir: dir,
      }),
    ).toBeUndefined();
    expect(place("anthropic:plan", "chat")).toBe("not_routable");
    expect(place("anthropic:key", "chat")).toBe("routable");
  });

  it("switches on a lone key when the row phrase matches, and refuses without writing when no account fits", async () => {
    writeStore({
      version: 1,
      profiles: {
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "fixture-key" }, // secret-scan-ok
      },
      accountPlace: { "anthropic:key": "not_routable" },
    });

    await expect(
      placeAccountForAllowedModel({
        provider: "anthropic",
        kind: "chat",
        rowPhrase: "in_your_plan",
        via: "page",
        agentDir: dir,
      }),
    ).rejects.toThrow(
      "No Claude account bills the way this model is shown, so nothing was switched on. To use one anyway, switch it on in Accounts & Pools, where you can see how each account bills.",
    );
    expect(place("anthropic:key", "chat")).toBe("not_routable");

    expect(
      await placeAccountForAllowedModel({
        provider: "anthropic",
        kind: "chat",
        rowPhrase: "pay_per_use",
        via: "page",
        agentDir: dir,
      }),
    ).toBe("anthropic:key");
    expect(place("anthropic:key", "chat")).toBe("routable");
  });

  it("matches an account for every mixed-account combination, Volcengine plan keys, and old provider spellings", async () => {
    const mixes: Array<{
      name: string;
      provider: string;
      store: AuthProfileStore;
      expectedPhrase?: string;
      expectedPlaced: string | undefined;
    }> = [
      {
        name: "plan sign-in + API key (key first)",
        provider: "anthropic",
        store: {
          version: 1,
          profiles: {
            "anthropic:key": { type: "api_key", provider: "anthropic", key: "k" }, // secret-scan-ok
            "anthropic:plan": {
              type: "oauth",
              provider: "anthropic",
              access: "a",
              refresh: "r",
              expires: Date.now() + HOUR,
            },
          },
          order: { anthropic: ["anthropic:key", "anthropic:plan"] },
          accountPlace: { "anthropic:key": "not_routable", "anthropic:plan": "not_routable" },
        },
        expectedPlaced: "anthropic:plan",
      },
      {
        name: "plan sign-in + paid-extra sign-in + API key (key first)",
        provider: "anthropic",
        store: {
          version: 1,
          profiles: {
            "anthropic:key": { type: "api_key", provider: "anthropic", key: "k" }, // secret-scan-ok
            "anthropic:extra": {
              type: "oauth",
              provider: "anthropic",
              access: "a",
              refresh: "r",
              expires: Date.now() + HOUR,
              metadata: { paidExtra: "on" },
            },
            "anthropic:plan": {
              type: "oauth",
              provider: "anthropic",
              access: "a",
              refresh: "r",
              expires: Date.now() + HOUR,
            },
          },
          order: { anthropic: ["anthropic:key", "anthropic:extra", "anthropic:plan"] },
          accountPlace: {
            "anthropic:key": "not_routable",
            "anthropic:extra": "not_routable",
            "anthropic:plan": "not_routable",
          },
        },
        expectedPlaced: "anthropic:plan",
      },
      {
        name: "paid-extra sign-in + API key (key first)",
        provider: "anthropic",
        store: {
          version: 1,
          profiles: {
            "anthropic:key": { type: "api_key", provider: "anthropic", key: "k" }, // secret-scan-ok
            "anthropic:extra": {
              type: "oauth",
              provider: "anthropic",
              access: "a",
              refresh: "r",
              expires: Date.now() + HOUR,
              metadata: { paidExtra: "on" },
            },
          },
          order: { anthropic: ["anthropic:key", "anthropic:extra"] },
          accountPlace: { "anthropic:key": "not_routable", "anthropic:extra": "not_routable" },
        },
        expectedPlaced: "anthropic:extra",
      },
      {
        name: "custom router with flat_rate + pay_per_use (pay_per_use first)",
        provider: "my-router",
        store: {
          version: 1,
          profiles: {
            "my-router:pay": { type: "api_key", provider: "my-router", key: "k1" }, // secret-scan-ok
            "my-router:flat": { type: "api_key", provider: "my-router", key: "k2" }, // secret-scan-ok
          },
          order: { "my-router": ["my-router:pay", "my-router:flat"] },
          accountPlace: { "my-router:pay": "not_routable", "my-router:flat": "not_routable" },
          ownerBilling: {
            "my-router:pay": { default: { mode: "pay_per_use", by: "operator", at: "2026-12-01T00:00:00.000Z" } },
            "my-router:flat": { default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00.000Z" } },
          },
        },
        expectedPhrase: "in_your_plan",
        expectedPlaced: "my-router:flat",
      },
      {
        name: "custom router with free + pay_per_use (pay_per_use first)",
        provider: "my-router",
        store: {
          version: 1,
          profiles: {
            "my-router:pay": { type: "api_key", provider: "my-router", key: "k1" }, // secret-scan-ok
            "my-router:free": { type: "api_key", provider: "my-router", key: "k2" }, // secret-scan-ok
          },
          order: { "my-router": ["my-router:pay", "my-router:free"] },
          accountPlace: { "my-router:pay": "not_routable", "my-router:free": "not_routable" },
          ownerBilling: {
            "my-router:pay": { default: { mode: "pay_per_use", by: "operator", at: "2026-12-01T00:00:00.000Z" } },
            "my-router:free": { default: { mode: "free", by: "operator", at: "2026-12-01T00:00:00.000Z" } },
          },
        },
        expectedPhrase: "free",
        expectedPlaced: "my-router:free",
      },
      {
        name: "volcengine-plan row with a key saved as volcengine -> In your plan and switched on",
        provider: "volcengine-plan",
        store: {
          version: 1,
          profiles: {
            "volcengine:default": { type: "api_key", provider: "volcengine", key: "k1" }, // secret-scan-ok
          },
          accountPlace: { "volcengine:default": "not_routable" },
        },
        expectedPhrase: "in_your_plan",
        expectedPlaced: "volcengine:default",
      },
      {
        name: "old spelling z-ai virtual sign-in with paid extra usage -> zai row Plan, can cost extra and switched on",
        provider: "zai",
        store: {
          version: 1,
          profiles: {
            "z-ai:via:cliproxy:a1": {
              type: "api_key",
              provider: "z-ai",
              key: "k-virtual", // secret-scan-ok
              accountKind: "subscription",
              servedKinds: ["chat"],
              servedModels: ["glm-5.3"],
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a1",
                ref: "zai-1",
                label: "CLIProxyAPI",
              },
              metadata: { paidExtra: "on" },
            },
          },
          accountPlace: { "z-ai:via:cliproxy:a1": "not_routable" },
        },
        expectedPhrase: "plan_can_cost_extra",
        expectedPlaced: "z-ai:via:cliproxy:a1",
      },
      {
        name: "old spelling kimi-coding sign-in with paid extra usage -> kimi row Plan, can cost extra and switched on",
        provider: "kimi",
        store: {
          version: 1,
          profiles: {
            "kimi-coding:default": {
              type: "oauth",
              provider: "kimi-coding",
              access: "a",
              refresh: "r",
              expires: Date.now() + HOUR,
              metadata: { paidExtra: "on" },
            },
          },
          accountPlace: { "kimi-coding:default": "not_routable" },
        },
        expectedPhrase: "plan_can_cost_extra",
        expectedPlaced: "kimi-coding:default",
      },
      {
        name: "all accounts switched off (none placed, no refusal)",
        provider: "anthropic",
        store: {
          version: 1,
          profiles: {
            "anthropic:plan": {
              type: "oauth",
              provider: "anthropic",
              access: "a",
              refresh: "r",
              expires: Date.now() + HOUR,
            },
          },
          accountPlace: { "anthropic:plan": "not_routable" },
          operatorDisabled: { "anthropic:plan": { setAt: Date.now() - 1000 } },
        },
        expectedPlaced: undefined,
      },
    ];

    for (const mix of mixes) {
      await withStateDirEnv("allowed-model-mix-", async () => {
        saveAuthProfileStore(mix.store);
        const rowPhrase = billingPhraseServingKind(mix.provider, "chat");
        if (mix.expectedPhrase) {
          expect(rowPhrase, mix.name).toBe(mix.expectedPhrase);
        }
        const placed = await placeAccountForAllowedModel({
          provider: mix.provider,
          kind: "chat",
          rowPhrase,
          via: "page",
        });
        expect(placed, mix.name).toBe(mix.expectedPlaced);
      });
    }
  });

  it("records the model's non-billable phrase when allowing a Free model on a custom connection, keeping billable models off until allowed", async () => {
    const now = Date.now();
    writeStore({
      version: 1,
      accountYesSince: now - HOUR,
      profiles: {
        "my-router:default": { type: "api_key", provider: "my-router", key: "fixture-key" }, // secret-scan-ok
      },
      accountPlace: { "my-router:default": "not_routable" },
      ownerBilling: {
        "my-router:default": {
          models: {
            "free-x": { mode: "free", by: "operator", at: "2026-12-01T00:00:00.000Z" },
          },
        },
      },
    });

    // 1. Allow free-x: automatic chat can use free-x, while paid-y stays off and Used for shows chat Needs your OK.
    expect(
      await placeAccountForAllowedModel({
        provider: "my-router",
        kind: "chat",
        modelId: "free-x",
        rowPhrase: "free",
        via: "page",
        agentDir: dir,
      }),
    ).toBe("my-router:default");

    const storeAfterX = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
    expect(readAccountPlace(storeAfterX, "my-router:default", "chat", "free-x")).toBe("routable");
    expect(
      partitionRoutableProfiles({
        store: storeAfterX,
        provider: "my-router",
        kind: "chat",
        modelId: "free-x",
        order: ["my-router:default"],
        use: "automatic",
      }).routable,
    ).toEqual(["my-router:default"]);
    expect(providerRoutability({ store: storeAfterX, provider: "my-router", kind: "chat", modelId: "free-x" })).toEqual(
      {
        routable: true,
      },
    );

    // 2. Another model Y that bills stays not_routable; accountUsedFor shows chat off with Needs your OK.
    expect(readAccountPlace(storeAfterX, "my-router:default", "chat", "paid-y")).toBe("not_routable");
    expect(
      partitionRoutableProfiles({
        store: storeAfterX,
        provider: "my-router",
        kind: "chat",
        modelId: "paid-y",
        order: ["my-router:default"],
        use: "automatic",
      }).routable,
    ).toEqual([]);
    const chatUsedFor = accountUsedFor({ store: storeAfterX, profileId: "my-router:default" })?.find(
      (r) => r.kind === "chat",
    );
    expect(chatUsedFor).toMatchObject({
      routable: false,
      place: "not_routable",
      phrase: "pay_per_use",
      canBill: true,
      why: "needs_ok",
    });

    // 3. Allowing paid-y afterwards records a billable yes that covers paid-y.
    expect(
      await placeAccountForAllowedModel({
        provider: "my-router",
        kind: "chat",
        modelId: "paid-y",
        rowPhrase: "pay_per_use",
        via: "page",
        agentDir: dir,
      }),
    ).toBe("my-router:default");

    const storeAfterY = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
    expect(readAccountYes(storeAfterY, "my-router:default", "chat")?.phrase).toBe("pay_per_use");
    expect(readAccountPlace(storeAfterY, "my-router:default", "chat", "paid-y")).toBe("routable");
  });

  it("keeps a Volcengine Coding Plan model routable after Allow with accountYesSince set", async () => {
    const now = Date.now();
    writeStore({
      version: 1,
      accountYesSince: now - HOUR,
      profiles: {
        "volcengine:default": { type: "api_key", provider: "volcengine", key: "fixture-key" }, // secret-scan-ok
      },
      accountPlace: { "volcengine:default": "not_routable" },
    });

    expect(
      await placeAccountForAllowedModel({
        provider: "volcengine-plan",
        kind: "chat",
        modelId: "ark-code-latest",
        rowPhrase: "in_your_plan",
        via: "page",
        agentDir: dir,
      }),
    ).toBe("volcengine:default");

    const store = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
    expect(readAccountPlace(store, "volcengine:default", "chat", "ark-code-latest", "volcengine-plan")).toBe(
      "routable",
    );
  });

  it("skips a router copy that does not list the allowed model and switches on the serving key instead", async () => {
    await withStateDirEnv("allowed-model-virtual-non-serving-", async () => {
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-direct" }, // secret-scan-ok
          "anthropic:via:cliproxy:a1": {
            type: "api_key",
            provider: "anthropic",
            key: "sk-virtual", // secret-scan-ok
            accountKind: "subscription",
            servedKinds: ["chat"],
            servedModels: ["claude-other"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "claude-1",
              label: "CLIProxyAPI",
            },
          },
        },
        order: { anthropic: ["anthropic:via:cliproxy:a1", "anthropic:key"] },
        accountPlace: {
          "anthropic:via:cliproxy:a1": "not_routable",
          "anthropic:key": "not_routable",
        },
      });

      const rowPhrase = billingPhraseServingKind("anthropic", "chat", "claude-x");
      expect(rowPhrase).toBe("pay_per_use");
      expect(
        await placeAccountForAllowedModel({
          provider: "anthropic",
          kind: "chat",
          modelId: "claude-x",
          rowPhrase,
          via: "page",
        }),
      ).toBe("anthropic:key");

      clearRuntimeAuthProfileStoreSnapshots();
      const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      expect(readAccountPlace(store, "anthropic:key", "chat")).toBe("routable");
      expect(readAccountPlace(store, "anthropic:via:cliproxy:a1", "chat")).toBe("not_routable");
    });
  });

  it("keeps a concurrent second use's place when undoing a failed non-chat commit", async () => {
    const now = Date.now();
    writeStore({
      version: 1,
      accountYesSince: now - HOUR,
      profiles: {
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-direct" }, // secret-scan-ok
      },
    });

    await expect(
      placeAccountForAllowedModel({
        provider: "anthropic",
        kind: "pdf-reading",
        rowPhrase: "pay_per_use",
        via: "page",
        agentDir: dir,
        commit: () => {
          clearRuntimeAuthProfileStoreSnapshots();
          const current = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
          const existing = current.accountKindPlaces?.["anthropic:key"];
          writeStore({
            ...current,
            accountKindPlaces: {
              ...current.accountKindPlaces,
              "anthropic:key": {
                ...existing,
                places: { ...existing?.places, embedding: "routable" },
              },
            },
          });
          throw new Error("switch write failed");
        },
      }),
    ).rejects.toThrow("switch write failed");

    clearRuntimeAuthProfileStoreSnapshots();
    const after = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
    expect(storedAccountPlace(after, "anthropic:key", "pdf-reading")).toBeUndefined();
    expect(storedAccountPlace(after, "anthropic:key", "embedding")).toBe("routable");
  });
});

describe("allowing a model answers the last step of adding its account", () => {
  const ROUTER = "my-router:default";
  const OPENED_AT = 1_700_000_000_000;
  const operatorSet = (mode: "free" | "flat_rate" | "pay_per_use") => ({
    mode,
    by: "operator" as const,
    at: "2026-12-01T00:00:00.000Z",
  });

  /** A router just added: Chat and making images are off, and the last step is open. */
  function addedRouter(ownerBilling?: NonNullable<AuthProfileStore["ownerBilling"]>[string]) {
    writeStore({
      version: 1,
      accountYesSince: OPENED_AT - HOUR,
      profiles: { [ROUTER]: { type: "api_key", provider: "my-router", key: "fixture-key" } }, // secret-scan-ok
      accountPlace: { [ROUTER]: "not_routable" },
      accountKindPlaces: { [ROUTER]: { places: { "image-generation": "not_routable" }, stepOpenAt: OPENED_AT } },
      ...(ownerBilling ? { ownerBilling: { [ROUTER]: ownerBilling } } : {}),
    });
  }
  const read = () => ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
  const harnessMayUse = () =>
    accountConsentedForHarnessPool({ store: read(), profileId: ROUTER, record: undefined, provider: "my-router" });
  const allow = (
    modelId: string,
    rowPhrase: "free" | "pay_per_use" | "in_your_plan",
    extra: { via?: "page" | "model-allow"; commit?: () => void } = {},
  ) =>
    placeAccountForAllowedModel({
      provider: "my-router",
      kind: "chat",
      modelId,
      rowPhrase,
      via: extra.via ?? "page",
      ...(extra.commit ? { commit: extra.commit } : {}),
      agentDir: dir,
    });

  it.each(["page", "model-allow"] as const)(
    "leaves the step open on a yes to a model of an account that bills (%s)",
    async (via) => {
      addedRouter();
      expect(await allow("paid-y", "pay_per_use", { via })).toBe(ROUTER);
      expect(place(ROUTER, "chat")).toBe("routable");
      expect(isPlaceStepOpen(read(), ROUTER)).toBe(true);
      expect(harnessMayUse()).toBe(false);
      expect(place(ROUTER, "image-generation")).toBe("not_routable");
    },
  );

  it.each([
    ["page", "flat_rate", "in_your_plan"],
    ["model-allow", "flat_rate", "in_your_plan"],
    ["page", "free", "free"],
  ] as const)(
    "closes the step for an account that can't bill (%s, %s): its models follow it, and its other uses stay off",
    async (via, mode, phrase) => {
      addedRouter({ default: operatorSet(mode), models: { "paid-y": operatorSet("pay_per_use") } });
      expect(await allow("plan-x", phrase, { via })).toBe(ROUTER);
      expect(isPlaceStepOpen(read(), ROUTER)).toBe(false);
      expect(readAccountPlace(read(), ROUTER, "chat", "paid-y")).toBe("routable");
      expect(place(ROUTER, "image-generation")).toBe("not_routable");
    },
  );

  /** The same router, moved to another address: every use waits, one that can't bill included. */
  function movedRouter(extra: Partial<AuthProfileStore> = {}) {
    addedRouter({ default: operatorSet("flat_rate") });
    const store = read();
    const entry = store.accountKindPlaces?.[ROUTER];
    writeStore({
      ...store,
      ...extra,
      profiles: { ...store.profiles, ...extra.profiles },
      accountPlace: { ...store.accountPlace, ...extra.accountPlace },
      accountKindPlaces: { [ROUTER]: { ...entry, everyUseWaits: true } },
    });
  }

  it.each(["page", "model-allow"] as const)(
    "switches nothing on for a router moved to another address, and says where to (%s)",
    async (via) => {
      movedRouter();
      const commit = vi.fn();
      await expect(allow("plan-x", "in_your_plan", { via, commit })).rejects.toThrow(
        "Switch the use on in the account's Used for panel on the Accounts page",
      );
      expect(commit).not.toHaveBeenCalled();
      expect(place(ROUTER, "chat")).toBe("not_routable");
      expect(readAccountYes(read(), ROUTER, "chat")).toBeUndefined();
      expect(everyUseWaits(read(), ROUTER)).toBe(true);

      // That switch is the answer: the step closes, and the model can be allowed.
      await placeAccountForKind({ profileId: ROUTER, place: "routable", yes: { via: "page" }, agentDir: dir });
      expect(isPlaceStepOpen(read(), ROUTER)).toBe(false);
      await allow("plan-x", "in_your_plan", { via, commit });
      expect(commit).toHaveBeenCalledOnce();
      expect(place(ROUTER, "chat")).toBe("routable");
    },
  );

  it("switches on another account of the provider, not the one that waits", async () => {
    const other = "my-router:other";
    movedRouter({
      profiles: { [other]: { type: "api_key", provider: "my-router", key: "fixture-other" } }, // secret-scan-ok
      accountPlace: { [other]: "not_routable" },
    });
    expect(await allow("paid-y", "pay_per_use")).toBe(other);
    expect(place(ROUTER, "chat")).toBe("not_routable");
    expect(everyUseWaits(read(), ROUTER)).toBe(true);
  });

  it("leaves the step open for a plan's key that also runs its vendor's per-use models", async () => {
    const planKey = "volcengine-plan:default";
    writeStore({
      version: 1,
      accountYesSince: OPENED_AT - HOUR,
      profiles: { [planKey]: { type: "api_key", provider: "volcengine-plan", key: "fixture-key" } }, // secret-scan-ok
      accountPlace: { [planKey]: "not_routable" },
      accountKindPlaces: { [planKey]: { places: {}, stepOpenAt: OPENED_AT } },
    });
    expect(
      await placeAccountForAllowedModel({
        provider: "volcengine-plan",
        kind: "chat",
        modelId: "ark-code-latest",
        rowPhrase: "in_your_plan",
        via: "page",
        agentDir: dir,
      }),
    ).toBe(planKey);
    expect(isPlaceStepOpen(read(), planKey)).toBe(true);
  });

  it.each([OPENED_AT - HOUR, undefined])(
    "leaves the step open on a yes to a free model of an account that bills (yes kept since %s)",
    async (accountYesSince) => {
      addedRouter({ models: { "free-x": operatorSet("free") } });
      writeStore({ ...read(), accountYesSince });
      expect(await allow("free-x", "free")).toBe(ROUTER);
      expect(isPlaceStepOpen(read(), ROUTER)).toBe(true);
      expect(harnessMayUse()).toBe(false);
    },
  );

  it.each([
    ["example-large:cloud", "pay_per_use", true],
    ["llama3.2:3b", "free", false],
  ] as const)("a local Ollama's open step after a yes to %s (%s): open is %s", async (modelId, rowPhrase, open) => {
    const local = "ollama:default";
    writeStore({
      version: 1,
      accountYesSince: OPENED_AT - HOUR,
      profiles: { [local]: { type: "api_key", provider: "ollama", key: "ollama-local" } }, // secret-scan-ok: a local server's stand-in
      accountPlace: { [local]: "not_routable" },
      accountKindPlaces: { [local]: { places: {}, stepOpenAt: OPENED_AT } },
    });
    expect(
      await placeAccountForAllowedModel({
        provider: "ollama",
        kind: "chat",
        modelId,
        rowPhrase,
        via: "page",
        ...(rowPhrase === "pay_per_use" ? { named: [{ profileId: local }] } : {}),
        agentDir: dir,
      }),
    ).toBe(local);
    expect(isPlaceStepOpen(read(), local)).toBe(open);
  });

  it("the card names no account for a moved router, and approving it switches nothing on", async () => {
    movedRouter();
    const model = { provider: "my-router", kind: "chat", modelId: "plan-x", rowPhrase: "in_your_plan" } as const;
    expect(accountGoesOnWithModel(model, dir)).toBeUndefined();
    await expect(
      placeAccountForAllowedModel({
        ...model,
        via: "model-allow",
        card: { accountGoesOn: undefined },
        agentDir: dir,
      }),
    ).rejects.toThrow(AccountWaitsForAnswerError);
    expect(place(ROUTER, "chat")).toBe("not_routable");
    expect(everyUseWaits(read(), ROUTER)).toBe(true);
  });

  it("opens the step again when the model's switch could not be saved", async () => {
    addedRouter({ default: operatorSet("flat_rate") });
    await expect(
      allow("plan-x", "in_your_plan", {
        commit: () => {
          throw new Error("switch write failed");
        },
      }),
    ).rejects.toThrow("switch write failed");
    expect(place(ROUTER, "chat")).toBe("not_routable");
    expect(read().accountKindPlaces?.[ROUTER]).toEqual({
      places: { "image-generation": "not_routable" },
      stepOpenAt: OPENED_AT,
    });
  });
});
