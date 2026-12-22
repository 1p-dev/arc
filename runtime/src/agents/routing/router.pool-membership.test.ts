import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool } from "./pools-store.js";
import { autoProvidersInRoutingOrder, keylessProviderInPool } from "./router.js";
import { setRoutingDbPathForTests } from "./store.js";

/**
 * D-1207 at the router's provider level (Plan Owner, 7 Dec 2026: the live route check must not be the only guard for
 * who pays): a provider whose only stored account sits in G1 is not a candidate for a Default chat, and is for a G1
 * chat. A provider with no stored account at all (keyless) stays a Default candidate through the payer policy, and is
 * never one inside a named pool.
 */

const fixture = vi.hoisted(() => ({
  store: {
    version: 1,
    profiles: {
      "anthropic:default-one": { type: "api_key", provider: "anthropic", key: "test-a" }, // secret-scan-ok -- inert test fixture
      "openai:g1-only": { type: "api_key", provider: "openai", key: "test-b" }, // secret-scan-ok -- inert test fixture
    },
  } as unknown as AuthProfileStore,
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => fixture.store,
}));

vi.mock("../auth-profiles/extension-ready.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/extension-ready.js")>()),
  isCredentialExtensionInstalled: () => true,
  isProviderExtensionAvailableForRouter: () => true,
}));

vi.mock("../auth-profiles/routability.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/routability.js")>()),
  servedKindsOfStoredProfile: () => ["chat"],
}));

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "t1207-router-pools-"));
  setRoutingDbPathForTests(join(dir, "routing.db"));
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:default-one"],
    strategy: { kind: "inherit" },
  });
  writeAccountPool({
    id: "g1",
    name: "G1",
    isDefault: false,
    accountOrder: ["openai:g1-only"],
    strategy: { kind: "inherit" },
  });
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe("router provider candidates follow each pool's own list (D-1207)", () => {
  it("leaves the G1-only provider out of a Default chat", () => {
    const providers = autoProvidersInRoutingOrder({}, { poolId: DEFAULT_ACCOUNT_POOL_ID }).providers;
    expect(providers).toContain("anthropic");
    expect(providers).not.toContain("openai");
  });

  it("serves a config-defined (keyless) account only in the pools that list its row (review P2-6)", () => {
    const g1 = {
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["ollama:config"],
      strategy: { kind: "inherit" as const },
    };
    writeAccountPool(g1);
    const def = readAccountPool(DEFAULT_ACCOUNT_POOL_ID)!;
    expect(keylessProviderInPool("ollama", g1)).toBe(true);
    expect(keylessProviderInPool("ollama", def)).toBe(false);
    // A keyless provider with no row anywhere (a fixture) keeps the payer policy: Default yes, a named pool no.
    expect(keylessProviderInPool("fixture-keyless", def)).toBe(true);
    expect(keylessProviderInPool("fixture-keyless", g1)).toBe(false);
  });

  it("offers a G1 chat only G1's provider", () => {
    const providers = autoProvidersInRoutingOrder(
      {},
      { resolvedPool: { poolId: "g1", source: "session_explicit" } },
    ).providers;
    expect(providers).toContain("openai");
    expect(providers).not.toContain("anthropic");
  });
});
