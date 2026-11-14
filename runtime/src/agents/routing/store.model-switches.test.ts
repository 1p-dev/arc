import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearAllowedModelsOfProvider,
  closeRoutingStore,
  readAllowedModelKeys,
  readKindLists,
  readKindOrder,
  readModelSwitches,
  readNotRoutableModelKeys,
  resetKindLists,
  routingStoreRevision,
  setModelNotRoutable,
  setModelSwitch,
  setRoutingDbPathForTests,
  writeKindLists,
  writeKindOrder,
} from "./store.js";

describe("a model's switch and a kind's order, stored apart (routing experience)", () => {
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("writes an order and no switch: a drag never marks a row as placed", async () => {
    await writeKindOrder("judgement", ["b/2", "a/1", "c/3"]);
    expect(readKindOrder("judgement")).toEqual(["b/2", "a/1", "c/3"]);
    expect(readModelSwitches("judgement")).toEqual({ allowed: [], blocked: [] });
    expect(readKindLists("judgement")).toEqual({ routable: ["b/2", "a/1", "c/3"], notRoutable: [] });
  });

  it("writes a switch and leaves the order alone", async () => {
    await writeKindOrder("judgement", ["a/1"]);
    expect(setModelSwitch("judgement", "b/2", "always")).toBe(true);
    expect(setModelSwitch("judgement", "c/3", "never")).toBe(true);
    expect(readKindOrder("judgement")).toEqual(["a/1"]);
    expect(readKindLists("judgement")).toEqual({ routable: ["a/1"], notRoutable: ["c/3"], allowed: ["b/2"] });
  });

  it("keeps one switch for a model and kind, replaces it, and takes it away", () => {
    expect(setModelSwitch("chat", "openai/gpt-6", "never")).toBe(true);
    const revision = routingStoreRevision();
    expect(setModelSwitch("chat", "openai/gpt-6", "never")).toBe(false);
    expect(routingStoreRevision()).toBe(revision);
    expect(setModelSwitch("chat", "openai/gpt-6", "always")).toBe(true);
    expect(readModelSwitches("chat")).toEqual({ allowed: ["openai/gpt-6"], blocked: [] });
    expect(setModelSwitch("chat", "openai/gpt-6", null)).toBe(true);
    expect(setModelSwitch("chat", "openai/gpt-6", null)).toBe(false);
    expect(readModelSwitches("chat")).toEqual({ allowed: [], blocked: [] });
  });

  it("keeps a switch for one kind from reaching another kind's model of the same key", () => {
    setModelSwitch("chat", "google/gemini-3", "never");
    expect(readModelSwitches("image-description").blocked).toEqual([]);
    setModelSwitch("image-description", "google/gemini-3", "always");
    expect(readModelSwitches("chat")).toEqual({ allowed: [], blocked: ["google/gemini-3"] });
  });

  it("answers the old chat reads from chat's switches: blocked models and allowed ones", () => {
    setModelNotRoutable("openai/gpt-6", true);
    setModelSwitch("chat", "openai/gpt-6-mini", "always");
    expect([...readNotRoutableModelKeys()]).toEqual(["openai/gpt-6"]);
    expect([...readAllowedModelKeys("chat")]).toEqual(["openai/gpt-6-mini"]);
    // Taking a block away leaves an allow alone, and a block alone is what it removes.
    expect(setModelNotRoutable("openai/gpt-6-mini", false)).toBe(false);
    expect(setModelNotRoutable("openai/gpt-6", false)).toBe(true);
    expect([...readAllowedModelKeys("chat")]).toEqual(["openai/gpt-6-mini"]);
  });

  it("clears the models allowed from a provider, and only that provider's and that kind's", () => {
    setModelSwitch("spoken-replies", "openai", "always");
    setModelSwitch("chat", "openai/gpt-6", "always");
    setModelSwitch("chat", "openai/gpt-6-mini", "always");
    setModelSwitch("chat", "openai-codex/gpt-6", "always");
    setModelSwitch("chat", "anthropic/opus", "never");
    expect(clearAllowedModelsOfProvider("chat", "OpenAI").toSorted()).toEqual(["openai/gpt-6", "openai/gpt-6-mini"]);
    expect(readModelSwitches("chat")).toEqual({ allowed: ["openai-codex/gpt-6"], blocked: ["anthropic/opus"] });
    // A kind whose rows are providers keys them by the provider id.
    expect(clearAllowedModelsOfProvider("spoken-replies", "openai")).toEqual(["openai"]);
    expect(clearAllowedModelsOfProvider("spoken-replies", "openai")).toEqual([]);
  });

  it("keeps the older two-list write: the order and the blocks, and the allowed models untouched", async () => {
    setModelSwitch("judgement", "x/allowed", "always");
    await writeKindLists("judgement", { routable: ["b/2", "b/2"], notRoutable: ["c/3", "b/2"] });
    expect(readKindLists("judgement")).toEqual({ routable: ["b/2"], notRoutable: ["c/3"], allowed: ["x/allowed"] });
    await writeKindLists("judgement", { routable: ["a/1"], notRoutable: [] });
    expect(readKindLists("judgement").notRoutable).toEqual([]);
  });

  it("resets a kind to its default order and clears its switches, and no other kind's", async () => {
    await writeKindOrder("judgement", ["a/1"]);
    setModelSwitch("judgement", "a/1", "always");
    setModelSwitch("web-search", "brave", "never");
    await resetKindLists("judgement");
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
    expect(readModelSwitches("web-search").blocked).toEqual(["brave"]);
  });
});
