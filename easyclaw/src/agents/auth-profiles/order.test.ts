import { describe, expect, it } from "vitest";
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
          keyRef: { source: "vault", provider: "easy", id: "managed-item" },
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

    expect(resolveAuthProfileOrder({ store, provider: "groq" })).toEqual([
      "groq:operator",
      "groq:easy-infrastructure",
    ]);
  });
});
