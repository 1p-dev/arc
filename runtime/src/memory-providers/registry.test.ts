import { describe, expect, it } from "vitest";
import { MEMORY_PROVIDERS, memoryProvider, providerFor } from "./registry.js";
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
