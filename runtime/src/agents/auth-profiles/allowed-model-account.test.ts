import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { placeAccountForAllowedModel } from "./account-place.js";
import {
  accountForAllowedModel,
  type AllowedModel,
  accountGoesOnWithModel,
  modelOwnYesWait,
} from "./allowed-model-account.js";
import { readAccountPlace, readAccountYes } from "./routability.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "./store.js";

const KEY = "openai:default";
const PLAN_KEY = "volcengine:default";
const SIGN_IN = "anthropic:plan";
const PER_USE: AllowedModel = { provider: "openai", kind: "chat", modelId: "gpt-6", rowPhrase: "pay_per_use" };
const PLAN: AllowedModel = {
  provider: "volcengine-plan",
  kind: "chat",
  modelId: "doubao-seed-2.1-pro",
  rowPhrase: "in_your_plan",
};
const SIGN_IN_MODEL: AllowedModel = {
  provider: "anthropic",
  kind: "chat",
  modelId: "claude-opus-5-5",
  rowPhrase: "in_your_plan",
};

describe("what a card says of the account when a model is allowed", () => {
  let dir = "";
  const savedSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;

  function seed(place: "routable" | "not_routable", yes = false): void {
    const at = Date.now() - 30_000;
    fs.writeFileSync(
      path.join(dir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        accountYesSince: at,
        profiles: {
          [KEY]: { type: "api_key", provider: "openai", key: "fixture-a" }, // secret-scan-ok: inert fixture
          [PLAN_KEY]: { type: "api_key", provider: "volcengine", key: "fixture-b" }, // secret-scan-ok: inert fixture
          [SIGN_IN]: { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: at + 3_600_000 },
        },
        accountPlace: { [KEY]: place, [PLAN_KEY]: place, [SIGN_IN]: place },
        ...(yes ? { accountYes: { [KEY]: { chat: { by: "operator", at, via: "page", phrase: "pay_per_use" } } } } : {}),
      }),
    );
    clearRuntimeAuthProfileStoreSnapshots();
  }

  beforeEach(() => {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "allowed-model-account-"));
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

  it("says the account goes on, with how the yes covers its other models", () => {
    seed("not_routable");
    expect(accountGoesOnWithModel(PER_USE, dir)).toBe("can_bill");
    // This plan's published terms bill nothing past it; nothing says so of the sign-in's plan.
    expect(accountGoesOnWithModel(PLAN, dir)).toBe("cannot_bill");
    expect(accountGoesOnWithModel(SIGN_IN_MODEL, dir)).toBe("can_bill");
  });

  it.each(["free", "flat_rate"] as const)(
    "speaks of a bill when one model of a router's sign-in is set to %s, since its other models go on too",
    (mode) => {
      const COPY = "openai-codex:via:cliproxy:a6";
      const setting = { mode, by: "operator", at: "2026-12-01T00:00:00.000Z" };
      const seedCopy = (paidExtra?: "off") => {
        fs.writeFileSync(
          path.join(dir, "auth-profiles.json"),
          JSON.stringify({
            version: 1,
            accountYesSince: Date.now() - 30_000,
            profiles: {
              "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "fixture-c" }, // secret-scan-ok: inert fixture
              [COPY]: {
                type: "api_key",
                provider: "openai-codex",
                key: "fixture-c", // secret-scan-ok: inert fixture
                accountKind: "subscription",
                servedModels: ["gpt-5.4", "gpt-5.5"],
                servedKinds: ["chat"],
                via: {
                  adapter: "cliproxy",
                  connectionProfileId: "cliproxy:default",
                  prefix: "a6",
                  ref: "idx-codex-6",
                  label: "CLIProxyAPI",
                },
                ...(paidExtra ? { metadata: { paidExtra } } : {}),
              },
            },
            accountPlace: { [COPY]: "not_routable" },
            ownerBilling: { [COPY]: { models: { "gpt-5.4": setting } } },
          }),
        );
        clearRuntimeAuthProfileStoreSnapshots();
      };
      const model: AllowedModel = {
        provider: "openai-codex",
        kind: "chat",
        modelId: "gpt-5.4",
        rowPhrase: mode === "free" ? "free" : "in_your_plan",
      };
      seedCopy();
      expect(accountGoesOnWithModel(model, dir)).toBe("can_bill");
      seedCopy("off");
      expect(accountGoesOnWithModel(model, dir)).toBe("cannot_bill");
    },
  );

  it("says nothing when the account is on already, or the provider has none", () => {
    seed("routable", true);
    expect(accountGoesOnWithModel(PER_USE, dir)).toBeUndefined();
    expect(accountGoesOnWithModel({ ...PER_USE, provider: "xai", modelId: "grok-5" }, dir)).toBeUndefined();
  });

  it("speaks of an account for a cloud model of a local Ollama only while the account is off", async () => {
    const ID = "ollama:default";
    const seedLocal = (place?: "routable" | "not_routable") => {
      fs.writeFileSync(
        path.join(dir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          accountYesSince: Date.now() - 30_000,
          profiles: { [ID]: { type: "api_key", provider: "ollama", key: "ollama-local" } }, // secret-scan-ok: a local server's stand-in
          ...(place ? { accountPlace: { [ID]: place } } : {}),
        }),
      );
      clearRuntimeAuthProfileStoreSnapshots();
    };
    const read = () => ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
    const cloud: AllowedModel = {
      provider: "ollama",
      kind: "chat",
      modelId: "example-large:cloud",
      rowPhrase: "pay_per_use",
    };
    const local: AllowedModel = { ...cloud, modelId: "llama3.2:3b", rowPhrase: "free" };
    // On already: the yes is the cloud model's own, and no account goes on.
    seedLocal("routable");
    expect(modelOwnYesWait("ollama", "chat", "ollama/example-large:cloud", dir)).toEqual({ accountOn: true });
    expect(modelOwnYesWait("ollama", "chat", "ollama/llama3.2:3b", dir)).toBeUndefined();
    seedLocal();
    expect(modelOwnYesWait("ollama", "chat", "ollama/example-large:cloud", dir)).toEqual({ accountOn: true });
    for (const model of [local, cloud]) {
      expect(accountGoesOnWithModel(model, dir)).toBeUndefined();
      expect(accountForAllowedModel(read(), model)).toEqual({ outcome: "nothing", on: [ID] });
    }

    seedLocal("not_routable");
    expect(accountGoesOnWithModel(local, dir)).toBe("cannot_bill");
    // Its other cloud models wait for a yes of their own each, so the card speaks of no other bill.
    expect(accountGoesOnWithModel(cloud, dir)).toBe("cannot_bill");
    expect(modelOwnYesWait("ollama", "chat", "ollama/example-large:cloud", dir)).toEqual({ accountOn: false });
    const approved = {
      via: "model-allow",
      card: { accountGoesOn: "cannot_bill" },
      named: [{ profileId: ID }],
    } as const;
    expect(await placeAccountForAllowedModel({ ...cloud, ...approved, agentDir: dir })).toBe(ID);
    expect(readAccountYes(read(), ID, "chat")?.phrase).toBe("free");
    expect(readAccountPlace(read(), ID, "chat", cloud.modelId, "ollama")).toBe("routable");
    expect(readAccountPlace(read(), ID, "chat", "another-large:cloud", "ollama")).toBe("not_routable");
    expect(modelOwnYesWait("ollama", "chat", "ollama/example-large:cloud", dir)).toBeUndefined();
  });

  it("agrees with the write: what the card says goes on is what approving switches on", async () => {
    seed("not_routable");
    for (const [model, profileId, phrase] of [
      [PER_USE, KEY, "pay_per_use"],
      [PLAN, PLAN_KEY, "in_your_plan"],
      [SIGN_IN_MODEL, SIGN_IN, "in_your_plan"],
    ] as const) {
      expect(accountGoesOnWithModel(model, dir)).toBeDefined();
      expect(await placeAccountForAllowedModel({ ...model, via: "model-allow", agentDir: dir })).toBe(profileId);
      const store = ensureAuthProfileStore(dir, { allowKeychainPrompt: false });
      expect(readAccountYes(store, profileId, "chat")?.phrase).toBe(phrase);
      expect(accountGoesOnWithModel(model, dir)).toBeUndefined();
    }
  });
});
