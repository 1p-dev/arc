import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAccountPlace, setAccountPlace } from "./account-place.js";
import { resolveAuthProfileOrder } from "./order.js";
import {
  chatRoutabilityOfProfile,
  partitionRoutableProfiles,
  planAccountServesKind,
  providerHasRoutablePlanAccount,
  providerRoutability,
} from "./routability.js";
import { selectAuthProfile } from "./select.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";

// The real catalogue: a Claude sign-in is a subscription and an Anthropic key
// bills per token; the ChatGPT sign-in is `openai-codex`, the OpenAI key is
// `openai`.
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

describe("an API key beside a subscription: the account order", () => {
  it("leaves the key out for a chat turn and keeps it for every other reader", () => {
    const store = claudeStore();
    expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([SUB]);
    expect(resolveAuthProfileOrder({ store, provider: "anthropic" })).toEqual([SUB, KEY]);
  });

  it("keeps the key out even when the operator's account order puts it first", () => {
    const store = claudeStore({ order: { anthropic: [KEY, SUB] } });
    expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([SUB]);
  });

  it("serves a key that is named on purpose", () => {
    expect(
      resolveAuthProfileOrder({ store: claudeStore(), provider: "anthropic", routableFor: "chat", named: [KEY] }),
    ).toEqual([SUB, KEY]);
  });

  it("serves the key once the operator places it routable", () => {
    const store = claudeStore({ accountPlace: { [KEY]: "routable" } });
    expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([SUB, KEY]);
  });

  it("serves the key while the subscription is switched off or placed out, since nothing else could serve", () => {
    const switchedOff = claudeStore({ operatorDisabled: { [SUB]: { setAt: Date.now() } } });
    expect(resolveAuthProfileOrder({ store: switchedOff, provider: "anthropic", routableFor: "chat" })).toContain(KEY);
    const placedOut = claudeStore({ accountPlace: { [SUB]: "not_routable" } });
    expect(resolveAuthProfileOrder({ store: placedOut, provider: "anthropic", routableFor: "chat" })).toEqual([KEY]);
  });

  it("counts a subscription that needs reconnecting, so the key beside it never starts billing by itself", () => {
    const lapsed = {
      version: 1,
      profiles: {
        "anthropic:setup": { type: "token", provider: "anthropic", token: "t", expires: Date.now() - HOUR },
        [KEY]: { type: "api_key", provider: "anthropic", key: "sk-test" }, // secret-scan-ok
      },
    } satisfies AuthProfileStore;
    expect(providerHasRoutablePlanAccount({ store: lapsed, provider: "anthropic" })).toBe(true);
    // The implicit default would not pick the provider; a chain's first row, a choice on purpose, still runs on the key.
    expect(
      providerRoutability({ store: lapsed, provider: "anthropic", kind: "chat", origin: "default" }),
    ).toMatchObject({
      routable: false,
      reason: "key_beside_plan",
    });
    expect(resolveAuthProfileOrder({ store: lapsed, provider: "anthropic", routableFor: "chat" })).toEqual([KEY]);
  });

  it("keeps the whole order when every account is placed out, since a choice on purpose may still use one", () => {
    const store = claudeStore({ accountPlace: { [SUB]: "not_routable", [KEY]: "not_routable" } });
    expect(resolveAuthProfileOrder({ store, provider: "anthropic", routableFor: "chat" })).toEqual([SUB, KEY]);
  });

  it("partitions an order into what routes and what is kept out, with the reason", () => {
    const parts = partitionRoutableProfiles({
      store: claudeStore(),
      provider: "anthropic",
      kind: "chat",
      order: [SUB, KEY],
    });
    expect(parts.routable).toEqual([SUB]);
    expect(parts.keptOut).toEqual([{ profileId: KEY, reason: "key_beside_plan" }]);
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

  it("answers routable for a provider with only keys, and no plan serves chat", () => {
    expect(providerRoutability({ store: keysOnly, provider: "openai", kind: "chat", origin: "default" })).toEqual({
      routable: true,
    });
    expect(planAccountServesKind({ store: keysOnly, providers: ["anthropic", "openai"] })).toBe(false);
  });
});

describe("a key on another provider", () => {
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

  it("is kept out of a row Player One chose by itself while a subscription serves chat", () => {
    const planServesKind = planAccountServesKind({ store: codexAndOpenAi, providers: ["openai-codex", "openai"] });
    expect(planServesKind).toBe(true);
    expect(
      providerRoutability({
        store: codexAndOpenAi,
        provider: "openai",
        kind: "chat",
        origin: "default",
        planServesKind,
      }),
    ).toEqual({ routable: false, reason: "plan_serves_kind", keptOut: ["openai:key"] });
  });

  it("stays routable in a row the operator wrote, since no plan account of that provider serves it", () => {
    expect(
      providerRoutability({
        store: codexAndOpenAi,
        provider: "openai",
        kind: "chat",
        origin: "placed",
        planServesKind: true,
      }),
    ).toEqual({ routable: true });
  });

  it("reports the verdict for an account the way a page or a tool reads it", () => {
    const answer = chatRoutabilityOfProfile({
      store: codexAndOpenAi,
      profileId: "openai:key",
      servesChat: () => true,
    });
    expect(answer).toEqual({ routable: false, reason: "plan_serves_kind" });
    expect(
      chatRoutabilityOfProfile({
        store: { ...codexAndOpenAi, accountPlace: { "openai:key": "routable" } },
        profileId: "openai:key",
        servesChat: () => true,
      }),
    ).toEqual({ place: "routable", routable: true });
  });

  it("does not count a plan account of a provider that serves no chat", () => {
    expect(planAccountServesKind({ store: codexAndOpenAi, providers: ["openai"] })).toBe(false);
    expect(providerHasRoutablePlanAccount({ store: codexAndOpenAi, provider: "openai-codex" })).toBe(true);
  });
});

describe("a subscription at its limit", () => {
  it("ends on the subscription and never selects the key", () => {
    const store = cooled(claudeStore(), SUB);
    const sel = selectAuthProfile({ store, provider: "anthropic", routableFor: "chat" });
    expect(sel.profileId).toBe(SUB);
    expect(sel.allInCooldown).toBe(true);
    expect(sel.order).toEqual([SUB]);
    // Without the rule (every other kind), the key serves, as it always did.
    expect(selectAuthProfile({ store, provider: "anthropic" }).profileId).toBe(KEY);
  });

  it("is served by the key once the operator makes it routable", () => {
    const store = { ...cooled(claudeStore(), SUB), accountPlace: { [KEY]: "routable" as const } };
    const sel = selectAuthProfile({ store, provider: "anthropic", routableFor: "chat" });
    expect(sel.profileId).toBe(KEY);
    expect(sel.allInCooldown).toBe(false);
  });

  it("serves a key the user named for this chat, and not one the rotation chose", () => {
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
  });
});

describe("an account's place, kept with its credentials", () => {
  let agentDir: string;
  let previousSingleStore: string | undefined;

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "account-place-"));
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({ version: 1, profiles: claudeStore().profiles }),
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
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("persists beside the profiles, is read back, and clears to the default", async () => {
    expect(await setAccountPlace({ profileId: KEY, place: "routable", agentDir })).toBe(true);
    const onDisk = JSON.parse(fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"));
    expect(onDisk.accountPlace).toEqual({ [KEY]: "routable" });
    expect(Object.keys(onDisk.profiles).toSorted()).toEqual([KEY, SUB].toSorted());
    expect(ensureAuthProfileStore(agentDir).accountPlace).toEqual({ [KEY]: "routable" });

    expect(await clearAccountPlace({ profileId: KEY, agentDir })).toBe(true);
    expect(ensureAuthProfileStore(agentDir).accountPlace).toBeUndefined();
    expect(await clearAccountPlace({ profileId: KEY, agentDir })).toBe(false);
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
