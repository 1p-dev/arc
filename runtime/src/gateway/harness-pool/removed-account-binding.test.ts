/**
 * Removing an account and the harness's pool binding. The clean-up touches only records bound to a pool, so a bound
 * harness keeps its pool, and an unbound record is left exactly as stored. Every read here passes the auth store, as
 * production does (open chat, session target, the harness pools view). Real routing.db in a temp directory.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../../agents/routing/pools-store.js";
import {
  closeRoutingStore,
  readHarnessPoolValue,
  removeProfilesFromHarnessPoolValues,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
} from "../../agents/routing/store.js";
import { resolveEffectiveHarnessPool } from "./effective-pool.js";

const REMOVED = "anthropic:default";

/** The auth store after the removal: the removed account is gone, one unrelated key is left. */
const storeAfterRemoval = {
  version: 1,
  profiles: { "xai:api-key": { type: "api_key", provider: "xai", key: "x" } },
} as unknown as AuthProfileStore;

let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-account-binding-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: [],
    strategy: { kind: "inherit" },
  });
  writeAccountPool({
    id: "kimi-code-pool",
    name: "Kimi",
    isDefault: false,
    accountOrder: [],
    strategy: { kind: "inherit" },
  });
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  closeRoutingStore();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("an account removal and the harness's pool binding", () => {
  it("a bound record is cleaned and keeps its pool, never Default", async () => {
    writeHarnessPoolValue("kimi", {
      accounts: [{ profileId: "kimi:default" }],
      out: [REMOVED],
      poolId: "kimi-code-pool",
    });
    await removeProfilesFromHarnessPoolValues([REMOVED]);

    expect(readHarnessPoolValue("kimi")).toEqual({
      accounts: [{ profileId: "kimi:default" }],
      poolId: "kimi-code-pool",
    });
    const resolved = resolveEffectiveHarnessPool({ harness: "kimi", store: storeAfterRemoval });
    expect(resolved).toMatchObject({ unreadable: false, poolId: "kimi-code-pool" });
  });

  it("a bound record whose lists named only the removed account still keeps its pool, never Default", async () => {
    writeHarnessPoolValue("opencode", { accounts: [{ profileId: REMOVED }], poolId: "kimi-code-pool" });
    await removeProfilesFromHarnessPoolValues([REMOVED]);

    expect(readHarnessPoolValue("opencode")).toEqual({ accounts: [], poolId: "kimi-code-pool" });
    const resolved = resolveEffectiveHarnessPool({ harness: "opencode", store: storeAfterRemoval });
    expect(resolved).toMatchObject({ unreadable: false, poolId: "kimi-code-pool" });
  });

  it("an unbound record is left exactly as stored by the clean-up", async () => {
    writeHarnessPoolValue("opencode", { accounts: [{ profileId: REMOVED }] });
    writeHarnessPoolValue("kimi", { accounts: [], out: [REMOVED] });
    await removeProfilesFromHarnessPoolValues([REMOVED]);

    expect(readHarnessPoolValue("opencode")).toEqual({ accounts: [{ profileId: REMOVED }] });
    expect(readHarnessPoolValue("kimi")).toEqual({ accounts: [], out: [REMOVED] });
  });

  // Read with the auth store, as production does. An unbound list is left as stored.
  it("leaves an unbound list as stored and reads it with the auth store", async () => {
    writeHarnessPoolValue("opencode", { accounts: [{ profileId: REMOVED }] });
    await removeProfilesFromHarnessPoolValues([REMOVED]);

    expect(resolveEffectiveHarnessPool({ harness: "opencode", store: storeAfterRemoval })).toMatchObject({
      poolId: DEFAULT_ACCOUNT_POOL_ID,
    });
  });
});
