import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getApiKeyForModel } from "../model-auth.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { resolveAuthProfileOrder, resolveAuthProfileOrderForUse } from "./order.js";
import { selectAuthProfile } from "./select.js";
import type { AuthProfileStore } from "./types.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

/**
 * D-1207 (Frank, 7 Dec 2026): Default is an ordinary pool. A Default chat is offered only the accounts in Default's own
 * list: a G1-only Claude account is never a Default candidate, whatever else is set. D-1205: no isDefault bypass.
 */

const model = {
  id: "claude-sonnet-4-6",
  name: "claude-sonnet-4-6",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2048,
} as const;

function store(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:default-one": { type: "api_key", provider: "anthropic", key: "test-default-key" }, // secret-scan-ok -- inert test fixture
      "anthropic:g1-only": { type: "api_key", provider: "anthropic", key: "test-g1-key" }, // secret-scan-ok -- inert test fixture
    },
    ...extra,
  } as AuthProfileStore;
}

function pools(defaultOrder: string[]) {
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: defaultOrder,
    strategy: { kind: "inherit" },
  });
  writeAccountPool({
    id: "g1",
    name: "G1",
    isDefault: false,
    accountOrder: ["anthropic:g1-only"],
    strategy: { kind: "inherit" },
  });
}

describe("Default Pool reads its own list (D-1207)", () => {
  const prevKey = process.env.ANTHROPIC_API_KEY;
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "t1207-default-pool-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
  });

  afterEach(() => {
    if (prevKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = prevKey;
    }
    setRoutingDbPathForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it("offers a Default chat only Default's accounts, and the G1 chat only G1's", () => {
    pools(["anthropic:default-one"]);
    expect(
      resolveAuthProfileOrder({
        store: store(),
        provider: "anthropic",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
      }),
    ).toEqual(["anthropic:default-one"]);
    expect(resolveAuthProfileOrder({ store: store(), provider: "anthropic", routableFor: "chat" })).toEqual([
      "anthropic:default-one",
    ]);
    expect(
      resolveAuthProfileOrder({ store: store(), provider: "anthropic", poolId: "g1", routableFor: "chat" }),
    ).toEqual(["anthropic:g1-only"]);
  });

  it("ignores a stale pick of the G1 account in a Default chat", () => {
    pools(["anthropic:default-one"]);
    const sel = selectAuthProfile({
      store: store(),
      provider: "anthropic",
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      preferredProfile: "anthropic:g1-only",
      preferredSource: "user",
      routableFor: "chat",
    });
    expect(sel.order).not.toContain("anthropic:g1-only");
    expect(sel.profileId).toBe("anthropic:default-one");
  });

  it("never fills in the G1 account when nothing in Default's list may serve", () => {
    pools(["anthropic:default-one"]);
    const result = resolveAuthProfileOrderForUse({
      store: store({ accountPlace: { "anthropic:default-one": "not_routable", "anthropic:g1-only": "routable" } }),
      provider: "anthropic",
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      routableFor: "chat",
      use: "automatic",
    });
    expect(result.order).not.toContain("anthropic:g1-only");
  });

  it("reaches the G1 account neither by its list nor by the env-key fallback when Default holds no Claude account", async () => {
    pools([]);
    process.env.ANTHROPIC_API_KEY = "test-env-key"; // secret-scan-ok -- inert test fixture
    expect(
      resolveAuthProfileOrder({
        store: store(),
        provider: "anthropic",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
      }),
    ).toEqual([]);
    const key = await getApiKeyForModel({
      model: model as never,
      store: store(),
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      routableFor: "chat",
    }).catch(() => undefined);
    expect(key?.profileId).not.toBe("anthropic:g1-only");
    expect(key?.apiKey).not.toBe("test-g1-key");
  });
});
