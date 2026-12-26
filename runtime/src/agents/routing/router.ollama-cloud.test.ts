import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureAuthProfileStore, saveAuthProfileStore } from "../auth-profiles.js";
import { placeAccountForAllowedModel } from "../auth-profiles/account-place.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { _routerInternals, flushRouterCaches, resolveRoute } from "./router.js";
import { setModelSwitch, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

// One local Ollama account serves its own models, which are free, and models it passes on to Ollama Cloud, which bill.
// The router judges the model, so a cloud one is used automatically only after the operator's yes.

const LOCAL = "llama3.2:3b";
const CLOUD = "example-large:cloud";
const ID = "ollama:default";

function chainOf(route: ReturnType<typeof resolveRoute>): string[] {
  return [...(route.primary ? [`${route.primary.provider}/${route.primary.model}`] : []), ...route.fallbacks];
}

describe("the router and a local Ollama's cloud models", () => {
  const previous = process.env.PLAYER_ONE_STATE_DIR;

  function refresh(): void {
    flushRouterCaches();
    _routerInternals.primedCatalogForTests = {
      known: new Set([`ollama/${CLOUD}`, `ollama/${LOCAL}`]),
      capabilities: new Map(),
      contextWindows: new Map(),
      inputs: new Map(),
      firstModelByProvider: new Map([["ollama", CLOUD]]),
      rankedModelsByProvider: new Map([["ollama", [CLOUD, LOCAL]]]),
      signature: "ollama-cloud-fixture",
    };
  }

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-ollama-cloud-"));
    process.env.PLAYER_ONE_STATE_DIR = path.join(dir, "state");
    fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    upsertProvider({ id: "ollama", type: "ollama", enabled: true, discovery: false }, "operator");
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [ID]: { type: "api_key", provider: "ollama", key: "ollama-local" } },
      accountPlace: { [ID]: "routable" },
      accountYesSince: 1_700_000_000_000,
    };
    saveAuthProfileStore(store);
    refresh();
  });

  afterEach(() => {
    if (previous === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previous;
    }
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    _routerInternals.primedCatalogForTests = null;
    flushRouterCaches();
  });

  it("leads with a local model where a cloud one is ranked first", () => {
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual([`ollama/${LOCAL}`]);
  });

  it("passes over a cloud model in the default chain, first or as a fallback, and says why", () => {
    writeRoutingTable({ default: { models: [`ollama/${CLOUD}`, `ollama/${LOCAL}`] } });
    refresh();
    const first = resolveRoute({ cfg: {}, context: {} });
    expect(chainOf(first)).toEqual([`ollama/${LOCAL}`]);
    expect(first.dropped).toContainEqual({
      ref: `ollama/${CLOUD}`,
      reason: "account_not_routable",
      wasPrimary: true,
    });

    writeRoutingTable({ default: { models: [`ollama/${LOCAL}`, `ollama/${CLOUD}`] } });
    refresh();
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual([`ollama/${LOCAL}`]);
  });

  it("uses the cloud model once the operator has allowed it", async () => {
    writeRoutingTable({ default: { models: [`ollama/${CLOUD}`, `ollama/${LOCAL}`] } });
    // The switch alone is no yes to what bills: the row waits for the operator's OK.
    setModelSwitch("chat", `ollama/${CLOUD}`, "always");
    refresh();
    expect(resolveRoute({ cfg: {}, context: {} }).dropped).toContainEqual(
      expect.objectContaining({ ref: `ollama/${CLOUD}`, needsOk: true }),
    );

    await placeAccountForAllowedModel({
      provider: "ollama",
      kind: "chat",
      modelId: CLOUD,
      rowPhrase: "pay_per_use",
      via: "page",
      named: [{ profileId: ID }],
    });
    expect(ensureAuthProfileStore().ownerBilling?.[ID]?.models?.[CLOUD]?.yes?.chat).toMatchObject({ via: "page" });
    refresh();
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual([`ollama/${CLOUD}`, `ollama/${LOCAL}`]);
  });
});
