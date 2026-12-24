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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RoutableKind } from "../../canon/account-routability.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { billingPhraseServingKind } from "../model-billing.js";
import { placeAccountForAllowedModel } from "./account-place.js";
import {
  accountUsedFor,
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

function writeStore(store: AuthProfileStore) {
  fs.writeFileSync(path.join(dir, "auth-profiles.json"), JSON.stringify(store));
  clearRuntimeAuthProfileStoreSnapshots();
}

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
    expect(readAccountPlace(store, "volcengine:default", "chat", "ark-code-latest")).toBe("routable");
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
