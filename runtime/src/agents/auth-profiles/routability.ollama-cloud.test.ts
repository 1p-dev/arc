import { describe, expect, it } from "vitest";
import { runsOnOllamaCloud } from "../ollama-defaults.js";
import {
  billingPhraseOfStoredProfile,
  providerRoutability,
  readAccountPlace,
  storedProfileCanBill,
  writeNewAccountPlacements,
} from "./routability.js";
import type { AuthProfileStore } from "./types.js";

const ID = "ollama:default";
const LOCAL = "llama3.2:3b";
const CLOUD = "example-large:cloud";

/** A local Ollama as setup stores it: the stand-in key, placed as a new account, with no yes from the operator. */
function localOllama(): AuthProfileStore {
  const store: AuthProfileStore = {
    version: 1,
    profiles: { [ID]: { type: "api_key", provider: "ollama", key: "ollama-local" } },
    accountYesSince: 1_700_000_000_000,
  };
  writeNewAccountPlacements({ store, profileId: ID });
  return store;
}

describe("a local Ollama's own models and the ones it passes on to Ollama Cloud", () => {
  it("knows a cloud model by its tag", () => {
    for (const id of [CLOUD, "Example-Large:Cloud", "example-large:120b-cloud"]) {
      expect(runsOnOllamaCloud(id), id).toBe(true);
    }
    for (const id of [LOCAL, "cloud", "cloud-writer:7b", "example-large", undefined]) {
      expect(runsOnOllamaCloud(id), String(id)).toBe(false);
    }
  });

  it("reads a local model as free and uses it automatically", () => {
    const store = localOllama();
    expect(billingPhraseOfStoredProfile(store, ID, LOCAL, "ollama")).toBe("free");
    expect(readAccountPlace(store, ID, "chat", LOCAL, "ollama")).toBe("routable");
    expect(providerRoutability({ store, provider: "ollama", kind: "chat", modelId: LOCAL })).toEqual({
      routable: true,
    });
  });

  it.each([CLOUD, "example-large:120b-cloud"])(
    "reads %s as pay per use and holds it for the operator's yes",
    (model) => {
      const store = localOllama();
      expect(billingPhraseOfStoredProfile(store, ID, model, "ollama")).toBe("pay_per_use");
      expect(storedProfileCanBill(store, ID, model, "ollama")).toBe(true);
      expect(readAccountPlace(store, ID, "chat", model, "ollama")).toBe("not_routable");
      expect(providerRoutability({ store, provider: "ollama", kind: "chat", modelId: model })).toMatchObject({
        routable: false,
        canBill: true,
        keptOut: [ID],
      });
    },
  );

  it("keeps holding a cloud model when the yes was for the free account", () => {
    const store = localOllama();
    store.accountYes = { [ID]: { chat: { by: "operator", at: 1_700_000_000_001, via: "page", phrase: "free" } } };
    expect(readAccountPlace(store, ID, "chat", CLOUD, "ollama")).toBe("not_routable");
    expect(readAccountPlace(store, ID, "chat", LOCAL, "ollama")).toBe("routable");
  });
});
