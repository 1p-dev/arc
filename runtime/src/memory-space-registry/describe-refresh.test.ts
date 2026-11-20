import { describe, expect, it, vi } from "vitest";
import type { AccountAccess, AccountSpace } from "../memory-providers/types.js";
import { refreshDescriptionsFromListing, type DescribeRefreshDeps } from "./describe-refresh.js";
import { staleAccounts, DESCRIPTION_STALE_MS } from "./describe-stale.js";
import type { DescriptionWrite, StoredMemorySpace } from "./store.js";

// Frank, 2026-11-20: the registry caches each space's title and description,
// with where each came from and when it was read, refreshed whenever an
// account's spaces are listed.

const access: AccountAccess = { url: "https://fold.example.com", key: async (use) => use("key") };

function row(over: Partial<StoredMemorySpace>): StoredMemorySpace {
  return {
    id: "m-1",
    kind: "connected",
    provider: "fold-community",
    spaceId: "8f0e2c1a-7c4b-4b8e-9b0e-2f1d3c4b5a69",
    title: "Old title",
    account: "acc-1",
    indexSource: "manual-fold:1",
    indexMade: null,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

function deps(rows: StoredMemorySpace[], guide?: DescribeRefreshDeps["guide"]) {
  const writes: Array<{ id: string; write: DescriptionWrite }> = [];
  const value: DescribeRefreshDeps = {
    stored: () => rows,
    mayReadGuide: (id) => id !== "acc-billing",
    accountUrl: (id) => (id === "acc-1" ? "https://fold.example.com" : "https://other.example.com"),
    write: (id, write) => {
      writes.push({ id, write });
    },
    guide,
    now: () => 1_000,
  };
  return { value, writes };
}

const listed = (summary: string): AccountSpace[] => [
  { id: "8F0E2C1A-7C4B-4B8E-9B0E-2F1D3C4B5A69", title: "Research", summary },
];

describe("refreshing descriptions from a listing", () => {
  it("records the provider's title and description for each space the listing reaches", async () => {
    const { value, writes } = deps([row({})]);
    await refreshDescriptionsFromListing(
      { provider: "fold-community", url: "https://fold.example.com", access },
      listed("Pricing notes."),
      value,
    );

    expect(writes).toEqual([
      { id: "m-1", write: { title: "Research", description: "Pricing notes.", from: "provider" } },
    ]);
  });

  it("reads the space's own guide through its provider when the listing gives no description", async () => {
    const guide = vi.fn(async () => "# Memory\n\nDecisions about pricing.\n");
    const { value, writes } = deps([row({})], guide);
    await refreshDescriptionsFromListing(
      { provider: "fold-community", url: "https://fold.example.com", access },
      listed(""),
      value,
    );

    expect(guide).toHaveBeenCalledWith(access, "8f0e2c1a-7c4b-4b8e-9b0e-2f1d3c4b5a69");
    expect(writes[0]?.write).toEqual({ title: "Research", description: "Decisions about pricing.", from: "guide" });
  });

  it("builds a line when the guide cannot be read", async () => {
    const { value, writes } = deps([row({})], async () => {
      throw new Error("401");
    });
    await refreshDescriptionsFromListing(
      { provider: "fold-community", url: "https://fold.example.com", access },
      listed(""),
      value,
    );

    expect(writes[0]?.write.from).toBe("built");
    expect(writes[0]?.write.description).toContain("Research");
  });

  it("never touches a space connected from an account at another address", async () => {
    const { value, writes } = deps([row({ account: "acc-2" })]);
    await refreshDescriptionsFromListing(
      { provider: "fold-community", url: "https://fold.example.com", access },
      listed("Pricing."),
      value,
    );

    expect(writes).toEqual([]);
  });

  it("keeps a guide's opening read within the day rather than reading it again", async () => {
    const guide = vi.fn(async () => "Text.");
    const fresh = row({ described: { description: "Read earlier.", from: "guide", titleFrom: "provider", at: 900 } });
    const { value, writes } = deps([fresh], guide);
    await refreshDescriptionsFromListing(
      { provider: "fold-community", url: "https://fold.example.com", access },
      listed(""),
      value,
    );

    expect(guide).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("never reads a guide unasked from an account that could bill by surprise", async () => {
    const guide = vi.fn(async () => "Text.");
    const { value, writes } = deps([row({ account: "acc-billing" })], guide);
    value.accountUrl = () => "https://fold.example.com";
    await refreshDescriptionsFromListing(
      { provider: "fold-community", url: "https://fold.example.com", access },
      listed(""),
      value,
    );

    expect(guide).not.toHaveBeenCalled();
    expect(writes[0]?.write.from).toBe("built");
  });

  it("does not fail the listing when the registry cannot be read", async () => {
    const { value } = deps([]);
    value.stored = () => {
      throw new Error("db closed");
    };
    await expect(
      refreshDescriptionsFromListing(
        { provider: "fold-community", url: "https://fold.example.com", access },
        listed("x"),
        value,
      ),
    ).resolves.toBeUndefined();
  });
});

describe("the MCP list refreshes only what is stale, and only where it cannot bill", () => {
  it("never relists an account that could bill by surprise", async () => {
    const { refreshStaleDescriptions, resetStaleDescriptionsForTests } = await import("./describe-stale.js");
    resetStaleDescriptionsForTests();
    const list = vi.fn(async () => undefined);
    await refreshStaleDescriptions({
      stored: () => [row({ account: "billing" }), row({ id: "m-2", account: "free" })],
      mayAsk: (id) => id === "free",
      list,
      now: () => 10 * DESCRIPTION_STALE_MS,
    });
    expect(list.mock.calls).toEqual([["free"]]);
  });

  it("asks the accounts whose connected spaces were never described or not within the hour", () => {
    const now = 10 * DESCRIPTION_STALE_MS;
    const stored = [
      row({ id: "a", account: "never" }),
      row({
        id: "b",
        account: "fresh",
        described: { description: "d", from: "provider", titleFrom: "provider", at: now - 1 },
      }),
      row({ id: "c", account: "old", described: { description: "d", from: "provider", titleFrom: "provider", at: 0 } }),
      row({ id: "d", kind: "instance", account: null }),
    ];
    expect(staleAccounts(stored, now).toSorted()).toEqual(["never", "old"]);
  });
});
