import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeRoutingStore,
  readKindLists,
  readKindSeed,
  resetKindLists,
  routingStoreRevision,
  setRoutingDbPathForTests,
  writeKindLists,
  writeKindSeed,
} from "./store.js";

describe("a kind's two lists in the routing store", () => {
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("is empty until the operator places something", () => {
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
  });

  it("keeps each list's order, and each kind's lists apart", () => {
    return writeKindLists("judgement", { routable: ["b/2", "a/1"], notRoutable: ["c/3"] }).then(async () => {
      await writeKindLists("web-search", { routable: ["brave"], notRoutable: [] });
      expect(readKindLists("judgement")).toEqual({ routable: ["b/2", "a/1"], notRoutable: ["c/3"] });
      expect(readKindLists("web-search")).toEqual({ routable: ["brave"], notRoutable: [] });
    });
  });

  it("replaces the lists whole, keeps a key placed twice in the routable one, and bumps the revision", async () => {
    await writeKindLists("judgement", { routable: ["a/1"], notRoutable: [] });
    const revision = routingStoreRevision();
    await writeKindLists("judgement", { routable: ["b/2", "b/2"], notRoutable: ["b/2", "c/3"] });
    expect(readKindLists("judgement")).toEqual({ routable: ["b/2"], notRoutable: ["c/3"] });
    expect(routingStoreRevision()).toBeGreaterThan(revision);
  });

  it("returns to the default order on reset", async () => {
    await writeKindLists("judgement", { routable: ["a/1"], notRoutable: ["b/2"] });
    await resetKindLists("judgement");
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
  });

  it("remembers the value of the old setting a seed carried", () => {
    expect(readKindSeed("judgement")).toBeUndefined();
    writeKindSeed("judgement", "openai/gpt-6-luna");
    expect(readKindSeed("judgement")).toBe("openai/gpt-6-luna");
    expect(readKindSeed("web-search")).toBeUndefined();
  });
});
