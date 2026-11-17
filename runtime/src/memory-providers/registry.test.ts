import { describe, expect, it } from "vitest";
import { MEMORY_PROVIDERS, addableProvider, addableProviders, memoryProvider, providerFor } from "./registry.js";
import { keptInOrderHere } from "./sleep.js";
import { MEMORY_PROVIDER_IDS } from "./types.js";

describe("the provider that keeps a Fold source is the one its stored config names", () => {
  it("reads a row with no backend as Fold Community's, so rows older than Fold keep working", () => {
    expect(providerFor({ config: { slug: "docs", projectId: "p1" } }).id).toBe("fold-community");
    expect(providerFor({ config: null }).id).toBe("fold-community");
    expect(providerFor({ config: { backend: "something-else" } }).id).toBe("fold-community");
  });

  it("reads a fold space as Fold's only when the config says so", () => {
    expect(providerFor({ config: { backend: "fold-spaces", slug: "notes" } }).id).toBe("fold-cloud");
  });
});

describe("what each provider declares is what search and the Accounts page read", () => {
  it("lists every provider once, under its own id", () => {
    expect(MEMORY_PROVIDERS.map((provider) => provider.id).toSorted()).toEqual([...MEMORY_PROVIDER_IDS].toSorted());
    for (const id of MEMORY_PROVIDER_IDS) {
      expect(memoryProvider(id).id).toBe(id);
    }
  });

  it("says Fold cannot bound a search by date and Fold Community can", () => {
    expect(memoryProvider("fold-cloud").declares.dateFilter).toBe(false);
    expect(memoryProvider("fold-community").declares.dateFilter).toBe(true);
  });

  it("bills a paying account per use, so it starts as only when you pick it", () => {
    expect(memoryProvider("fold-cloud").added?.bills).toBe("pay_per_use");
    expect(memoryProvider("fold-community").added?.bills).toBe("free");
    expect(memoryProvider("fold-community").own?.bills).toBe("included");
    expect(memoryProvider("instance-index").own?.bills).toBe("included");
  });

  it("says who keeps each one's spaces in order, who it shares with, what copies and what bills", () => {
    expect(memoryProvider("fold-community").declares).toMatchObject({
      sleep: "instance",
      sharesWith: [],
      copiesOut: true,
      copiesIn: false,
      meters: [],
    });
    expect(memoryProvider("fold-cloud").declares).toMatchObject({
      sleep: "provider",
      sharesWith: ["person", "team", "organisation"],
      copiesIn: true,
    });
    expect(memoryProvider("fold-cloud").declares.meters).toContain("search");
    expect(memoryProvider("instance-index").declares.sleep).toBe("none");
  });

  it("offers an account only for a provider that has one and lists its spaces", () => {
    expect(addableProviders().map((provider) => provider.id)).toEqual(["fold-community", "fold-cloud"]);
    expect(addableProvider("instance-index")).toBeNull();
    expect(addableProvider("mem0")).toBeNull();
    expect(addableProvider("fold-cloud")?.spaces.noun.one).toBe("space");
    expect(addableProvider("fold-community")?.spaces.noun.one).toBe("project");
  });

  it("opens a fold space whose row names no usable space as unavailable, with the reason", async () => {
    const opened = await providerFor({ config: { backend: "fold-spaces" } }).open({
      id: "manual-fold:x",
      type: "fold",
      name: "x",
      description: null,
      config: { backend: "fold-spaces", space: "Not A Space" },
      createdAt: "",
      updatedAt: "",
    });
    expect(opened).toEqual({ unavailable: expect.stringContaining("no Fold client could be built") });
  });
});

describe("Engram keeps in order only the spaces whose provider says the instance does", () => {
  it("takes a Memory Space that records no provider, which is the instance's own", () => {
    expect(keptInOrderHere({})).toBe(true);
    expect(keptInOrderHere({ provider: "fold-community" })).toBe(true);
  });

  it("leaves a space that its provider sleeps itself, or that nobody sleeps", () => {
    expect(keptInOrderHere({ provider: "fold-cloud" })).toBe(false);
    expect(keptInOrderHere({ provider: "instance-index" })).toBe(false);
  });
});
