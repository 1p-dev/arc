import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../../canon/account-pools-unreadable.js";
import {
  isModelFallbackFailureError,
  noConnectedProviderFailure,
  noRoutableModelFailure,
} from "../model-fallback-failure.js";
import { UNREADABLE_ACCOUNT_POOL_ID, writeAccountPool } from "../routing/pools-store.js";
import { closeRoutingStore, openRoutingStoreHandle, setRoutingDbPathForTests } from "../routing/store.js";
import { noteOwnersCard, ownersFailureOf, poolRefusalCard, refusalCardOf, withRefusalCard } from "./refusal-card.js";

let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "refusal-card-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

function shop(accountOrder: string[], chatOff = false): void {
  writeAccountPool({
    id: "shop",
    name: "Shop",
    isDefault: false,
    accountOrder,
    strategy: { kind: "inherit" },
    ...(chatOff ? { disabledKinds: { chat: true } } : {}),
  });
}

const causeOf = (reason: string, poolExists = true) =>
  poolRefusalCard({ poolId: "shop", poolName: "Shop", poolExists }, reason)?.noAnswer?.cause;

describe("the card of a turn its pool refused", () => {
  it("tells an empty pool, one with chat off, one that is gone and pools nobody can read apart", () => {
    shop([]);
    expect(causeOf("no accounts")).toEqual({ reason: "pool_no_chat_account", pool: "Shop", poolId: "shop" });
    shop(["openai:key"], true);
    expect(causeOf("chat is off")).toMatchObject({ reason: "pool_no_chat_account", poolState: "chat_off" });
    expect(causeOf("not found", false)).toMatchObject({ reason: "pool_no_chat_account", poolState: "gone" });
    expect(causeOf(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL)).toEqual({ reason: "pools_unreadable" });
    expect(poolRefusalCard({}, ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL)?.noAnswer?.cause).toEqual({
      reason: "pools_unreadable",
    });
    expect(poolRefusalCard({ poolId: UNREADABLE_ACCOUNT_POOL_ID }, "unreadable")?.noAnswer?.cause).toEqual({
      reason: "pools_unreadable",
    });
  });

  it("treats a pool whose stored account list can't be read as unreadable, not empty", () => {
    shop(["openai:key"]);
    const handle = openRoutingStoreHandle()!;
    handle.db.prepare("UPDATE account_pools SET account_order_json = ? WHERE id = ?").run("{bad", "shop");
    handle.bump();
    expect(causeOf('Could not read which accounts are in account pool "Shop".')).toEqual({
      reason: "pools_unreadable",
    });
  });

  it("claims no cause for a pool that has accounts or excludes Arc and was refused for something else", () => {
    shop(["openai:key"]);
    expect(poolRefusalCard({ poolId: "shop", poolName: "Shop", poolExists: true }, "not for this app")).toBeUndefined();
    writeAccountPool({
      id: "shop",
      name: "Shop",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude"],
    });
    expect(poolRefusalCard({ poolId: "shop", poolName: "Shop", poolExists: true }, "not for this app")).toBeUndefined();
  });

  it("offers no step, and leaves the message to the refusal's own sentence", () => {
    shop([]);
    const card = poolRefusalCard({ poolId: "shop", poolName: "Shop" }, "Shop has no accounts for chat.");
    expect(card?.message).toBe("Shop has no accounts for chat.");
    expect(card?.noAnswer).toMatchObject({ accounts: [], ownMessage: false });
    for (const step of ["use", "again", "paid"]) {
      expect(card?.noAnswer).not.toHaveProperty(step);
    }
  });
});

describe("whose message was refused", () => {
  it("is the owner's only where the caller says so", () => {
    shop([]);
    const pool = { poolId: "shop", poolName: "Shop" };
    expect(poolRefusalCard(pool, "no accounts")?.noAnswer?.ownMessage).toBe(false);
    expect(poolRefusalCard(pool, "no accounts", true)?.noAnswer?.ownMessage).toBe(true);
    expect(noConnectedProviderFailure({}).presentation.noAnswer?.ownMessage).toBe(false);
    expect(noConnectedProviderFailure({}, true).presentation.noAnswer?.ownMessage).toBe(true);
    expect(noRoutableModelFailure(true).presentation.noAnswer?.ownMessage).toBe(true);
  });
});

describe("where a card is held", () => {
  it("is beside the error, which stays the kind of error it was", () => {
    shop([]);
    const card = poolRefusalCard({ poolId: "shop" }, "no accounts");
    const error = withRefusalCard(new Error("no accounts"), card);
    expect(refusalCardOf(error)).toBe(card);
    expect(isModelFallbackFailureError(error)).toBe(false);
    expect(Object.keys(error)).toEqual([]);
    expect(refusalCardOf(withRefusalCard(new Error("plain"), undefined))).toBeUndefined();
    expect(refusalCardOf(undefined)).toBeUndefined();
  });

  it("is beside a run's result, so nothing that is sent to a client holds it", () => {
    shop([]);
    const card = poolRefusalCard({ poolId: "shop" }, "no accounts");
    const meta: { durationMs: number; error?: unknown } = { durationMs: 1 };
    noteOwnersCard(meta, card!);
    expect(JSON.stringify(meta)).toBe('{"durationMs":1}');
    expect(refusalCardOf(ownersFailureOf(meta, "why"))).toBe(card);
    const own = { kind: "role_ordering" };
    expect(ownersFailureOf({ error: own }, "why")).toBe(own);
  });
});
