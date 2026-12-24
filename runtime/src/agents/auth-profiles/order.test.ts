import { describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { resolveAuthProfileOrder } from "./order.js";
import type { AuthProfileStore } from "./types.js";

describe("resolveAuthProfileOrder", () => {
  it("accepts base-provider credentials for volcengine-plan auth lookup", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "volcengine:default": {
          type: "api_key",
          provider: "volcengine",
          key: "sk-test",
        },
      },
    };

    const order = resolveAuthProfileOrder({
      store,
      provider: "volcengine-plan",
    });

    expect(order).toEqual(["volcengine:default"]);
  });

  it("keeps infrastructure-managed credentials behind operator profiles", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "groq:easy-infrastructure": {
          type: "api_key",
          provider: "groq",
          keyRef: { source: "vault", provider: "player-one", id: "managed-item" },
          metadata: { vaultManaged: "managed-infrastructure-groq-v1" },
        },
        "groq:operator": {
          type: "api_key",
          provider: "groq",
          key: "operator-key", // secret-scan-ok
        },
      },
      usageStats: {
        "groq:easy-infrastructure": { lastUsed: 0 },
        "groq:operator": { lastUsed: 100 },
      },
      order: { groq: ["groq:operator"] },
    };

    expect(resolveAuthProfileOrder({ store, provider: "groq" })).toEqual(["groq:operator", "groq:easy-infrastructure"]);
  });

  function codexStoreWithRefreshFailure(
    failure: NonNullable<AuthProfileStore["usageStats"]>[string],
    deadExpires: number = Date.now() + 3_600_000,
  ): AuthProfileStore {
    const expires = Date.now() + 3_600_000;
    return {
      version: 1,
      profiles: {
        "openai-codex:dead": {
          type: "oauth",
          provider: "openai-codex",
          access: "a-dead",
          refresh: "r-dead",
          expires: deadExpires,
        },
        "openai-codex:h2": { type: "oauth", provider: "openai-codex", access: "a-h2", refresh: "r-h2", expires },
        "openai-codex:h3": { type: "oauth", provider: "openai-codex", access: "a-h3", refresh: "r-h3", expires },
      },
      usageStats: { "openai-codex:dead": failure },
      order: { "openai-codex": ["openai-codex:dead", "openai-codex:h2", "openai-codex:h3"] },
    };
  }

  it("orders a profile in transient oauth-refresh backoff behind healthy siblings (#483)", () => {
    const now = Date.now();
    const store = codexStoreWithRefreshFailure({
      oauthRefreshFailure: {
        credentialHash: "hash-dead",
        kind: "transient",
        attemptCount: 9,
        failedAt: now - 60 * 60_000,
        retryAt: now + 30 * 60_000,
      },
    });

    expect(resolveAuthProfileOrder({ store, provider: "openai-codex" })).toEqual([
      "openai-codex:h2",
      "openai-codex:h3",
      "openai-codex:dead",
    ]);
  });

  it("keeps the explicit order once the refresh backoff window has passed", () => {
    const now = Date.now();
    const store = codexStoreWithRefreshFailure({
      oauthRefreshFailure: {
        credentialHash: "hash-dead",
        kind: "transient",
        attemptCount: 9,
        failedAt: now - 2 * 60 * 60_000,
        retryAt: now - 60 * 60_000,
      },
    });

    expect(resolveAuthProfileOrder({ store, provider: "openai-codex" })).toEqual([
      "openai-codex:dead",
      "openai-codex:h2",
      "openai-codex:h3",
    ]);
  });

  it("sorts a terminal refresh state LAST: the chain is disabled until reconnect (ruling 27)", () => {
    // Before ruling 27 this was the #480 suppression path (no reorder, so a
    // dead chain was not re-requested by ordering). The standing disable now
    // keeps it out of selection and probing; ordering it last is the truth.
    const store = codexStoreWithRefreshFailure(
      {
        oauthRefreshFailure: {
          credentialHash: "hash-dead",
          kind: "terminal",
          attemptCount: 4,
          failedAt: Date.now() - 60_000,
        },
      },
      Date.now() - 60_000,
    );

    expect(resolveAuthProfileOrder({ store, provider: "openai-codex" })).toEqual([
      "openai-codex:h2",
      "openai-codex:h3",
      "openai-codex:dead",
    ]);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "places healthy accounts past their plan's own stop after open accounts and ahead of cooled accounts",
    () => {
      const now = Date.now();
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "anthropic:pro": {
            type: "oauth",
            provider: "anthropic",
            access: "a",
            refresh: "r",
            expires: now + 3_600_000,
          },
          "anthropic:max": {
            type: "oauth",
            provider: "anthropic",
            access: "b",
            refresh: "r",
            expires: now + 3_600_000,
          },
          "anthropic:cooled": {
            type: "oauth",
            provider: "anthropic",
            access: "c",
            refresh: "r",
            expires: now + 3_600_000,
          },
        },
        order: { anthropic: ["anthropic:pro", "anthropic:cooled", "anthropic:max"] },
        usageStats: {
          "anthropic:cooled": { usageCooldownUntil: now + 3_600_000, usageCooldownReason: "rate-limit-burst" },
        },
      };

      const isPastPlanStop = (id: string) => id === "anthropic:pro";
      expect(resolveAuthProfileOrder({ store, provider: "anthropic", now, isPastPlanStop })).toEqual([
        "anthropic:max",
        "anthropic:pro",
        "anthropic:cooled",
      ]);

      // A healthy preferred account still comes first even when past its plan stop.
      expect(
        resolveAuthProfileOrder({
          store,
          provider: "anthropic",
          preferredProfile: "anthropic:pro",
          now,
          isPastPlanStop,
        }),
      ).toEqual(["anthropic:pro", "anthropic:max", "anthropic:cooled"]);

      // Round-robin mode (no explicit order) applies the same three-tier partition.
      const roundRobinStore: AuthProfileStore = {
        ...store,
        order: undefined,
        usageStats: {
          ...store.usageStats,
          "anthropic:pro": { lastUsed: now - 10_000 },
          "anthropic:max": { lastUsed: now - 1_000 },
        },
      };
      expect(resolveAuthProfileOrder({ store: roundRobinStore, provider: "anthropic", now, isPastPlanStop })).toEqual([
        "anthropic:max",
        "anthropic:pro",
        "anthropic:cooled",
      ]);
    },
  );
});
