/**
 * Removing an account never moves a harness to Default Pool. A harness with no pool bound keeps its stored list as it
 * is, because an emptied list stops counting as customized and the next read would bind the harness to Default. Real
 * routing.db in a temp directory.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  it("an unbound list naming only the removed account stays as stored, and the harness does not resolve to Default", async () => {
    writeHarnessPoolValue("opencode", { accounts: [{ profileId: REMOVED }] });
    await removeProfilesFromHarnessPoolValues([REMOVED]);

    expect(readHarnessPoolValue("opencode")).toEqual({ accounts: [{ profileId: REMOVED }] });
    const resolved = resolveEffectiveHarnessPool({ harness: "opencode" });
    expect(resolved).toMatchObject({ unreadable: false, source: "legacy" });
    expect("poolId" in resolved ? resolved.poolId : undefined).not.toBe(DEFAULT_ACCOUNT_POOL_ID);
  });

  it("an unbound out naming only the removed account stays as stored, and the harness does not resolve to Default", async () => {
    writeHarnessPoolValue("kimi", { accounts: [], out: [REMOVED] });
    await removeProfilesFromHarnessPoolValues([REMOVED]);

    expect(readHarnessPoolValue("kimi")).toEqual({ accounts: [], out: [REMOVED] });
    const resolved = resolveEffectiveHarnessPool({ harness: "kimi" });
    expect(resolved).toMatchObject({ unreadable: false, source: "legacy" });
    expect("poolId" in resolved ? resolved.poolId : undefined).not.toBe(DEFAULT_ACCOUNT_POOL_ID);
  });

  it("the trap it avoids: the same unbound record emptied by hand does resolve to Default", () => {
    writeHarnessPoolValue("kimi", { accounts: [] });
    expect(resolveEffectiveHarnessPool({ harness: "kimi" })).toMatchObject({ poolId: DEFAULT_ACCOUNT_POOL_ID });
  });

  it("a bound record is cleaned and keeps its pool", async () => {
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
    expect(resolveEffectiveHarnessPool({ harness: "kimi" })).toMatchObject({
      unreadable: false,
      poolId: "kimi-code-pool",
    });
  });
});
