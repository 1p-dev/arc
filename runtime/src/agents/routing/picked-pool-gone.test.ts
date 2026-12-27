/** What a chat pays from when the pool picked for it no longer exists: nothing, until another pool is picked. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveEffectiveHarnessPool } from "../../gateway/harness-pool/effective-pool.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resolveActivePoolForContext } from "./active-pool.js";
import { DEFAULT_ACCOUNT_POOL_ID, deleteAccountPool, writeAccountPool } from "./pools-store.js";
import { flushRouterCaches, resolveRoute } from "./router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

// This copy does not carry the sign-in add-on a plan account of this provider needs: answer as an install with it.
vi.mock("../../canon/provider-extension-installed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../canon/provider-extension-installed.js")>()),
  isProviderExtensionInstalled: () => true,
  providerExtensionInstalledState: () => "installed" as const,
}));

const fixture = vi.hoisted(() => ({
  store: {
    version: 1,
    profiles: {
      "anthropic:work": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-a",
        refresh: "ref-a",
        expires: Date.now() + 3_600_000,
      },
    },
  } as unknown as AuthProfileStore,
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => fixture.store,
  loadAuthProfileStore: () => fixture.store,
}));

vi.mock("../auth-profiles/extension-ready.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/extension-ready.js")>()),
  mayCredentialExtensionServe: () => true,
  isProviderExtensionAvailableForRouter: () => true,
}));

vi.mock("../auth-profiles/routability.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/routability.js")>()),
  servedKindsOfStoredProfile: () => ["chat"],
}));

let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "picked-pool-gone-"));
  vi.stubEnv("PLAYER_ONE_HOME", path.join(scratch, "home"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", scratch);
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setRoutingDbPathForTests(path.join(scratch, "routing.db"));
  flushRouterCaches();
  writeRoutingTable({ default: { models: ["anthropic/claude-sonnet-4-6"] }, rules: [] });
  for (const [id, name] of [
    [DEFAULT_ACCOUNT_POOL_ID, "Default Pool"],
    ["studio", "Studio"],
  ] as const) {
    writeAccountPool({
      id,
      name,
      isDefault: id === DEFAULT_ACCOUNT_POOL_ID,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
    });
  }
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  vi.unstubAllEnvs();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("a chat whose picked pool no longer exists", () => {
  const picks = [
    ["the operator picked", { sessionPoolAssignedBy: "operator" as const }],
    [
      "it inherited from the operator's pick",
      { sessionPoolAssignedBy: "inherited" as const, sessionPoolInheritedFromOperator: true as const },
    ],
  ] as const;

  it.each(picks)("stops and says what to do for a pool %s, with Default Pool able to pay", (_label, pick) => {
    const route = () => resolveRoute({ cfg: {}, context: { poolId: "studio", ...pick } });
    expect(route()).toMatchObject({ primary: { provider: "anthropic" }, poolId: "studio" });

    deleteAccountPool("studio");
    flushRouterCaches();
    const stopped = route();
    expect(stopped).toMatchObject({ source: "none", poolRefused: true });
    expect(stopped.source === "none" && stopped.reason).toBe(
      'Account pool "studio" could not be found, so chat paused instead of falling back to another payer\'s accounts. Choose an active pool or restore it under Admin → Routing.',
    );
    expect(resolveRoute({ cfg: {}, context: {} })).toMatchObject({ primary: { provider: "anthropic" } });
  });

  it.each(picks)("keeps the missing pool, empty, for side runs and harness chats: %s", (_label, pick) => {
    deleteAccountPool("studio");
    const scope = { sessionPoolId: "studio", ...pick, agentId: "main", projectId: "default" };
    const missing = { poolId: "studio", pool: { id: "studio", accountOrder: [] } };
    expect(resolveActivePoolForContext(scope)).toMatchObject({ ...missing, exists: false });
    expect(
      resolveEffectiveHarnessPool({ harness: "claude", poolHarness: "claude", scope, store: fixture.store, cfg: {} }),
    ).toMatchObject({ ...missing, unreadable: false });
  });
});
