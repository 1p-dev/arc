import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { clearAccountPlace, setAccountPlace, writePlaceInStore } from "./account-place.js";
import { dropYesInStore, writeYesInStore } from "./account-yes.js";
import { resolveAuthProfileOrder } from "./order.js";
import { recheckAuthSingleStoreEnabled } from "./paths.js";
import { upsertAuthProfileWithLock } from "./profiles.js";
import {
  chatRoutabilityOfProfile,
  gainedBillingKinds,
  newAccountPlacements,
  otherPlanAccountServesChat,
  partitionRoutableProfiles,
  planCoverage,
  providerRoutability,
  readAccountPlace,
  readAccountYes,
  storedAccountPlace,
} from "./routability.js";
import { selectAuthProfile } from "./select.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";

/** Where a key added now goes for chat: the phase 1 question, one kind of the placements. */
function newAccountPlace(params: { store: AuthProfileStore; profileId: string }): "routable" | "not_routable" {
  return newAccountPlacements(params).find((placement) => placement.kind === "chat")?.place ?? "routable";
}

// The real catalogue: a Claude sign-in is a subscription and an Anthropic key
// bills per token; the ChatGPT sign-in is `openai-codex`, the OpenAI key is `openai`.
const HOUR = 60 * 60 * 1000;
const SUB = "anthropic:max";
const KEY = "anthropic:work";

function claudeStore(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [SUB]: { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: Date.now() + HOUR },
      [KEY]: { type: "api_key", provider: "anthropic", key: "sk-test" }, // secret-scan-ok
    },
    order: { anthropic: [SUB, KEY] },
    accountPlace: { [KEY]: "not_routable" },
    ...extra,
  };
}

function cooled(store: AuthProfileStore, ...ids: string[]): AuthProfileStore {
  const usageStats: NonNullable<AuthProfileStore["usageStats"]> = { ...store.usageStats };
  for (const id of ids) {
    usageStats[id] = { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "rate-limit-burst" };
  }
  return { ...store, usageStats };
}

describe("a key placed not routable: the account order", () => {
  it("leaves the key out for a chat turn and keeps it for every other reader", () => {
    const store = claudeStore();
    expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([SUB]);
    expect(resolveAuthProfileOrder({ store, provider: "anthropic" })).toEqual([SUB, KEY]);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "keeps the key out even when the operator's account order puts it first",
    () => {
      const store = claudeStore({ order: { anthropic: [KEY, SUB] } });
      expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([SUB]);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))("serves a key the user named", () => {
    expect(
      resolveAuthProfileOrder({ store: claudeStore(), provider: "anthropic", routableFor: "chat", named: [KEY] }),
    ).toEqual([SUB, KEY]);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "serves the key once the operator places it routable",
    () => {
      const store = claudeStore({ accountPlace: { [KEY]: "routable" } });
      expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([SUB, KEY]);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "keeps the whole order when every account is placed out, for a pin on one of the provider's models",
    () => {
      const store = claudeStore({ accountPlace: { [SUB]: "not_routable", [KEY]: "not_routable" } });
      expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([SUB, KEY]);
    },
  );

  it("partitions an order into what routes and what is kept out, with the reason", () => {
    const parts = partitionRoutableProfiles({
      store: claudeStore(),
      provider: "anthropic",
      kind: "chat",
      order: [SUB, KEY],
    });
    expect(parts.routable).toEqual([SUB]);
    expect(parts.keptOut).toEqual([{ profileId: KEY, reason: "placed_not_routable" }]);
  });

  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use.
  it("gives a row the operator allowed only the kept-out accounts that cannot bill, and a named pick any", () => {
    const store = claudeStore({ accountPlace: { [SUB]: "not_routable", [KEY]: "not_routable" } });
    const allowed = partitionRoutableProfiles({
      store,
      provider: "anthropic",
      kind: "chat",
      order: [SUB, KEY],
      use: "allowed",
    });
    expect(allowed.routable).toEqual([SUB]);
    const keyOnly = partitionRoutableProfiles({
      store,
      provider: "anthropic",
      kind: "chat",
      order: [KEY],
      use: "allowed",
    });
    expect(keyOnly).toMatchObject({ routable: [], refused: true });
    const named = partitionRoutableProfiles({
      store,
      provider: "anthropic",
      kind: "chat",
      order: [KEY],
      use: "on-purpose",
    });
    expect(named.routable).toEqual([KEY]);
  });

  it("does not re-evaluate: removing the subscription does not make the key routable", () => {
    const withoutSub = claudeStore();
    delete withoutSub.profiles[SUB];
    expect(chatRoutabilityOfProfile({ store: withoutSub, profileId: KEY })).toEqual({
      place: "not_routable",
      routable: false,
      reason: "placed_not_routable",
    });
  });
});

describe("an instance with only API keys is not touched by the rule", () => {
  const keysOnly: AuthProfileStore = {
    version: 1,
    profiles: {
      "anthropic:a": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
      "anthropic:b": { type: "api_key", provider: "anthropic", key: "sk-b" }, // secret-scan-ok
      "openai:a": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
    },
    order: { anthropic: ["anthropic:a", "anthropic:b"] },
  };

  it("walks the same accounts in the same order", () => {
    expect(resolveAuthProfileOrder({ store: keysOnly, provider: "anthropic", routableFor: "chat" })).toEqual(
      resolveAuthProfileOrder({ store: keysOnly, provider: "anthropic" }),
    );
  });

  it("answers routable for a provider with only keys, and places each added key routable", () => {
    expect(providerRoutability({ store: keysOnly, provider: "openai", kind: "chat" })).toEqual({ routable: true });
    expect(newAccountPlace({ store: keysOnly, profileId: "openai:a" })).toBe("routable");
    expect(otherPlanAccountServesChat({ store: keysOnly, excludeProfileId: "openai:a" })).toBe(false);
  });
});

describe("where a newly added key goes", () => {
  const codexAndOpenAi: AuthProfileStore = {
    version: 1,
    profiles: {
      "openai-codex:me": {
        type: "oauth",
        provider: "openai-codex",
        access: "a",
        refresh: "r",
        expires: Date.now() + HOUR,
      },
      "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
    },
  };

  it("is not routable when a subscription of any provider serves chat", () => {
    expect(otherPlanAccountServesChat({ store: codexAndOpenAi, excludeProfileId: "openai:key" })).toBe(true);
    expect(newAccountPlace({ store: codexAndOpenAi, profileId: "openai:key" })).toBe("not_routable");
  });

  it("is routable when the only plan account is the one being judged, or none exists", () => {
    expect(newAccountPlace({ store: codexAndOpenAi, profileId: "openai-codex:me" })).toBe("routable");
    expect(
      newAccountPlace({ store: claudeStore({ profiles: { [KEY]: claudeStore().profiles[KEY] } }), profileId: KEY }),
    ).toBe("routable");
  });

  it("counts a subscription that needs reconnecting, and not a switched-off or a voice-only one", () => {
    const lapsed: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:setup": { type: "token", provider: "anthropic", token: "t", expires: Date.now() - HOUR },
        [KEY]: { type: "api_key", provider: "anthropic", key: "sk-test" }, // secret-scan-ok
      },
    };
    expect(otherPlanAccountServesChat({ store: lapsed, excludeProfileId: KEY })).toBe(true);
    expect(
      otherPlanAccountServesChat({
        store: { ...lapsed, operatorDisabled: { "anthropic:setup": { setAt: Date.now() } } },
        excludeProfileId: KEY,
      }),
    ).toBe(false);
  });

  it("ignores plan accounts switched off in Arc (Use in Arc off) so a new key/router covers chat (T-1210)", () => {
    const offInArc: AuthProfileStore = {
      ...codexAndOpenAi,
      arcUse: {
        "openai-codex:me": { allowed: false, by: "operator", at: "2026-12-10T12:00:00.000Z" },
      },
    };
    expect(planCoverage({ store: offInArc, excludeProfileId: "openai:key" }).get("chat")).toBeUndefined();
    expect(otherPlanAccountServesChat({ store: offInArc, excludeProfileId: "openai:key" })).toBe(false);
    expect(newAccountPlace({ store: offInArc, profileId: "openai:key" })).toBe("routable");
  });

  it("ignores a plan account placed not_routable for chat, while keeping kinds where it is still routable (T-1210)", () => {
    const chatOff: AuthProfileStore = {
      ...codexAndOpenAi,
      accountPlace: { "openai-codex:me": "not_routable" },
    };
    const coverage = planCoverage({ store: chatOff, excludeProfileId: "openai:key" });
    expect(coverage.get("chat")).toBeUndefined();
    expect(coverage.get("image-description")).toEqual(["openai-codex:me"]);
    expect(otherPlanAccountServesChat({ store: chatOff, excludeProfileId: "openai:key" })).toBe(false);
    expect(newAccountPlace({ store: chatOff, profileId: "openai:key" })).toBe("routable");
  });

  it("still counts a cooling plan account so temporary limits do not make a pay-per-use key automatic for good", () => {
    const coolingPlan = cooled(claudeStore(), SUB);
    expect(planCoverage({ store: coolingPlan, excludeProfileId: KEY }).get("chat")).toEqual([SUB]);
    expect(otherPlanAccountServesChat({ store: coolingPlan, excludeProfileId: KEY })).toBe(true);
    expect(newAccountPlace({ store: coolingPlan, profileId: KEY })).toBe("not_routable");
  });
});

describe("a subscription at its limit", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "ends on the subscription and never selects the key",
    () => {
      const store = cooled(claudeStore(), SUB);
      const sel = selectAuthProfile({ store, provider: "anthropic", routableFor: "chat" });
      expect(sel.profileId).toBe(SUB);
      expect(sel.allInCooldown).toBe(true);
      expect(sel.order).toEqual([SUB]);
      // Without the rule (every other kind), the key serves, as it always did.
      expect(selectAuthProfile({ store, provider: "anthropic" }).profileId).toBe(KEY);
    },
  );

  it("is served by the key once the operator places it routable", () => {
    const store = { ...cooled(claudeStore(), SUB), accountPlace: { [KEY]: "routable" as const } };
    const sel = selectAuthProfile({ store, provider: "anthropic", routableFor: "chat" });
    expect(sel.profileId).toBe(KEY);
    expect(sel.allInCooldown).toBe(false);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "serves a key the user named for this chat, and not one the rotation chose",
    () => {
      const store = cooled(claudeStore(), SUB);
      const named = selectAuthProfile({
        store,
        provider: "anthropic",
        routableFor: "chat",
        preferredProfile: KEY,
        preferredSource: "user",
      });
      expect(named.profileId).toBe(KEY);
      const sticky = selectAuthProfile({
        store,
        provider: "anthropic",
        routableFor: "chat",
        preferredProfile: KEY,
        preferredSource: "auto",
      });
      expect(sticky.profileId).toBe(SUB);
    },
  );
});

describe("an account's place, kept with its credentials and decided once at the add", () => {
  let agentDir: string;
  let previousSingleStore: string | undefined;

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    // The process keeps its first answer, and the order tests above already asked for it (a named account does).
    recheckAuthSingleStoreEnabled();
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "account-place-"));
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({ version: 1, profiles: { [SUB]: claudeStore().profiles[SUB] } }),
      "utf8",
    );
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    recheckAuthSingleStoreEnabled();
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("places a key added beside a subscription not routable, and a key added with none routable, and never again", async () => {
    await upsertAuthProfileWithLock({
      profileId: KEY,
      credential: { type: "api_key", provider: "anthropic", key: "sk-test" }, // secret-scan-ok
      agentDir,
    });
    expect(ensureAuthProfileStore(agentDir).accountPlace).toEqual({ [KEY]: "not_routable" });

    // Reconnecting the same account is not an add: its place stands.
    await upsertAuthProfileWithLock({
      profileId: KEY,
      credential: { type: "api_key", provider: "anthropic", key: "sk-test-2" }, // secret-scan-ok
      agentDir,
    });
    expect(ensureAuthProfileStore(agentDir).accountPlace).toEqual({ [KEY]: "not_routable" });

    // The operator moves it; later changes to the accounts do not.
    expect(await setAccountPlace({ profileId: KEY, place: "routable", agentDir })).toBe(true);
    await upsertAuthProfileWithLock({
      profileId: "anthropic:two",
      credential: { type: "api_key", provider: "anthropic", key: "sk-two" }, // secret-scan-ok
      agentDir,
    });
    expect(ensureAuthProfileStore(agentDir).accountPlace).toEqual({
      [KEY]: "routable",
      "anthropic:two": "not_routable",
    });
  });

  it("places a key added where no plan account serves routable", async () => {
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles: {} }), "utf8");
    await upsertAuthProfileWithLock({
      profileId: KEY,
      credential: { type: "api_key", provider: "anthropic", key: "sk-test" }, // secret-scan-ok
      agentDir,
    });
    expect(ensureAuthProfileStore(agentDir).accountPlace).toEqual({ [KEY]: "routable" });
    // A subscription added later does not demote it.
    await upsertAuthProfileWithLock({
      profileId: SUB,
      credential: { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: Date.now() + HOUR },
      agentDir,
    });
    expect(ensureAuthProfileStore(agentDir).accountPlace).toEqual({ [KEY]: "routable" });
  });

  it("persists beside the profiles, is read back, and clears to no stored place", async () => {
    expect(await setAccountPlace({ profileId: SUB, place: "not_routable", agentDir })).toBe(true);
    const onDisk = JSON.parse(fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"));
    expect(onDisk.accountPlace).toEqual({ [SUB]: "not_routable" });
    expect(await clearAccountPlace({ profileId: SUB, agentDir })).toBe(true);
    expect(ensureAuthProfileStore(agentDir).accountPlace).toBeUndefined();
    expect(await clearAccountPlace({ profileId: SUB, agentDir })).toBe(false);
  });

  it("refuses an account that does not exist, and a name that only the object prototype has", async () => {
    expect(await setAccountPlace({ profileId: "anthropic:nope", place: "routable", agentDir })).toBe(false);
    expect(await setAccountPlace({ profileId: "constructor", place: "routable", agentDir })).toBe(false);
    expect(await setAccountPlace({ profileId: "__proto__", place: "routable", agentDir })).toBe(false);
  });

  it("drops a malformed place on load", () => {
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: claudeStore().profiles,
        accountPlace: { [KEY]: "sideways", [SUB]: "not_routable" },
      }),
      "utf8",
    );
    expect(ensureAuthProfileStore(agentDir).accountPlace).toEqual({ [SUB]: "not_routable" });
  });
});

// The coordinator's item 5 under Frank's rule (2026-11-16): a use an account gained after its places were stored is not
// used automatically until the operator's yes, while it bills. An account with no stored places keeps today's answer.
describe("a kind an account gained after its places were stored", () => {
  const key = { type: "api_key" as const, provider: "openai", key: "sk-o" }; // secret-scan-ok
  const plan = {
    type: "oauth" as const,
    provider: "openai-codex",
    access: "a",
    refresh: "r",
    expires: Date.now() + HOUR,
  };

  // Voice routing, 2026-11-16: a call's lists (Listening on calls, Realtime) are the account's Live calls use.
  it("reads and writes a call list's place and yes under the account's Live calls use", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: { "openai:key": key },
      accountKindPlaces: { "openai:key": { places: { "live-voice": "not_routable" } } },
    };
    expect(readAccountPlace(store, "openai:key", "call-listening")).toBe("not_routable");
    expect(readAccountPlace(store, "openai:key", "realtime")).toBe("not_routable");
    expect(storedAccountPlace(store, "openai:key", "realtime")).toBe("not_routable");
    writePlaceInStore(store, "openai:key", "call-listening", "routable", { via: "page" });
    expect(store.accountKindPlaces?.["openai:key"]?.places).toEqual({ "live-voice": "routable" });
    expect(Object.keys(store.accountYes?.["openai:key"] ?? {})).toEqual(["live-voice"]);
    expect(readAccountYes(store, "openai:key", "realtime")).toBeDefined();
    // Whoever writes or drops a yes keys it by the use: no later caller can key it under a call's list.
    writeYesInStore(store, "openai:key", "realtime", { by: "operator", at: 1, via: "page", phrase: "pay_per_use" });
    expect(Object.keys(store.accountYes?.["openai:key"] ?? {})).toEqual(["live-voice"]);
    dropYesInStore(store, "openai:key", "call-listening");
    expect(store.accountYes?.["openai:key"]?.["live-voice"]).toBeUndefined();
  });

  it("holds a key's gained use until the operator's yes, and counts it for the census", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: { "openai:key": key },
      accountKindPlaces: { "openai:key": { places: { "image-generation": "routable" } } },
    };
    expect(readAccountPlace(store, "openai:key", "image-generation")).toBe("routable");
    expect(readAccountPlace(store, "openai:key", "transcription")).toBe("not_routable");
    expect(providerRoutability({ store, provider: "openai", kind: "transcription" })).toMatchObject({
      routable: false,
      canBill: true,
    });
    expect(gainedBillingKinds(store)).toEqual([
      expect.objectContaining({
        profileId: "openai:key",
        provider: "openai",
        kinds: expect.arrayContaining(["transcription"]),
      }),
    ]);
    // The operator's yes for the use is its place: once stored, it is used automatically.
    store.accountKindPlaces = {
      "openai:key": { places: { "image-generation": "routable", transcription: "routable" } },
    };
    expect(providerRoutability({ store, provider: "openai", kind: "transcription" })).toEqual({ routable: true });
  });

  it("keeps today's answer for an account with no stored places, and for a use that cannot bill", () => {
    const never: AuthProfileStore = { version: 1, profiles: { "openai:key": key } };
    expect(readAccountPlace(never, "openai:key", "transcription")).toBeUndefined();
    expect(providerRoutability({ store: never, provider: "openai", kind: "transcription" })).toEqual({
      routable: true,
    });
    expect(gainedBillingKinds(never)).toEqual([]);
    const signIn: AuthProfileStore = {
      version: 1,
      profiles: { "openai-codex:me": plan },
      accountKindPlaces: { "openai-codex:me": { places: {} } },
    };
    expect(readAccountPlace(signIn, "openai-codex:me", "image-description")).toBeUndefined();
    expect(gainedBillingKinds(signIn)).toEqual([]);
  });
});
