import { describe, expect, it } from "vitest";
import { appendNewProfileToExplicitOrder } from "./profiles.js";
import type { AuthProfileStore } from "./types.js";

function storeWithOrder(order?: Record<string, string[]>): AuthProfileStore {
  return {
    version: 1,
    profiles: {},
    ...(order ? { order } : {}),
  };
}

// An explicit order is the COMPLETE rotation candidate set, so a newly
// connected account must be appended or it is stranded outside rotation and
// never gets a usage chip.
describe("appendNewProfileToExplicitOrder", () => {
  it("appends a new profile behind an existing explicit order", () => {
    const store = storeWithOrder({ anthropic: ["anthropic:second", "anthropic:default"] });
    const appended = appendNewProfileToExplicitOrder(store, "anthropic:third", "anthropic");
    expect(appended).toBe(true);
    expect(store.order?.anthropic).toEqual([
      "anthropic:second",
      "anthropic:default",
      "anthropic:third",
    ]);
  });

  it("is a no-op when the profile is already listed", () => {
    const store = storeWithOrder({ anthropic: ["anthropic:default"] });
    expect(appendNewProfileToExplicitOrder(store, "anthropic:default", "anthropic")).toBe(false);
    expect(store.order?.anthropic).toEqual(["anthropic:default"]);
  });

  it("is a no-op when the provider has no explicit order", () => {
    const store = storeWithOrder({ "openai-codex": ["openai-codex:default"] });
    expect(appendNewProfileToExplicitOrder(store, "anthropic:third", "anthropic")).toBe(false);
    expect(store.order?.["openai-codex"]).toEqual(["openai-codex:default"]);
  });

  it("matches order keys across provider-id normalization", () => {
    const store = storeWithOrder({ "z.ai": ["zai:default"] });
    const appended = appendNewProfileToExplicitOrder(store, "zai:work", "zai");
    expect(appended).toBe(true);
    expect(store.order?.["z.ai"]).toEqual(["zai:default", "zai:work"]);
  });
});
