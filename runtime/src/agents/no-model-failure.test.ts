import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { NO_ROUTABLE_MODEL_MESSAGE, NO_ROUTABLE_MODEL_TITLE } from "./model-fallback-failure.js";
import { runWithModelFallback } from "./model-fallback.js";
import { noModelToRunOnFailure, routeIsEmptyBecauseNotRoutable } from "./no-model-failure.js";
import { setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import { _routerInternals, flushRouterCaches, resolveProviderConnectivity } from "./routing/router.js";
import { setRoutingDbPathForTests } from "./routing/store.js";

// Every connected account placed out of automatic use: routing names no model,
// does not fall back to one, and a turn that is not a person's pick (a job, a
// teammate, a channel) stops with a card that names the fix.

const KEYS_OUT: AuthProfileStore = {
  version: 1,
  profiles: {
    "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
    "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
  },
  accountPlace: { "anthropic:work": "not_routable", "openai:key": "not_routable" },
};

function prime(): void {
  _routerInternals.primedCatalogForTests = {
    known: new Set(["anthropic/flag-a", "openai/flag-o"]),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    firstModelByProvider: new Map([
      ["anthropic", "flag-a"],
      ["openai", "flag-o"],
    ]),
    signature: "no-model-fixture",
  };
}

describe("a turn with nothing routable to run on", () => {
  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-model-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    for (const id of ["anthropic", "openai"]) {
      upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
    }
    flushRouterCaches();
    prime();
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    _routerInternals.primedCatalogForTests = null;
    flushRouterCaches();
  });

  it("names the fix, not a missing provider", async () => {
    await withStateDirEnv("no-model-state-", async () => {
      saveAuthProfileStore(KEYS_OUT);
      flushRouterCaches();
      prime();
      expect(routeIsEmptyBecauseNotRoutable({})).toBe(true);
      const failure = noModelToRunOnFailure({});
      expect(failure.presentation.title).toBe(NO_ROUTABLE_MODEL_TITLE);
      expect(failure.presentation.message).toBe(NO_ROUTABLE_MODEL_MESSAGE);
      expect(failure.presentation.message).toContain("Select a model");
    });
  });

  it("fails a walk that names no model with the same card, and tries nothing", async () => {
    await withStateDirEnv("no-model-walk-", async () => {
      saveAuthProfileStore(KEYS_OUT);
      flushRouterCaches();
      prime();
      let ran = 0;
      await expect(
        runWithModelFallback({
          cfg: {},
          provider: "",
          model: "",
          run: async () => {
            ran += 1;
            return "never";
          },
        }),
      ).rejects.toMatchObject({ presentation: { title: NO_ROUTABLE_MODEL_TITLE } });
      expect(ran).toBe(0);
    });
  });

  it("keeps the plain no-provider refusal when nothing is connected", async () => {
    await withStateDirEnv("no-model-none-", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-model-empty-"));
      setProvidersDbPathForTests(path.join(dir, "providers.db"));
      saveAuthProfileStore({ version: 1, profiles: {} });
      flushRouterCaches();
      prime();
      expect(resolveProviderConnectivity({}).ids).toEqual([]);
      expect(routeIsEmptyBecauseNotRoutable({})).toBe(false);
      expect(noModelToRunOnFailure({}).presentation.title).not.toBe(NO_ROUTABLE_MODEL_TITLE);
    });
  });

  it("serves a model the person picked (a pin) on a provider whose accounts are all placed out", async () => {
    await withStateDirEnv("no-model-pin-", async ({ stateDir }) => {
      saveAuthProfileStore(KEYS_OUT);
      const agentDir = path.join(stateDir, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      saveAuthProfileStore(KEYS_OUT, agentDir);
      flushRouterCaches();
      prime();
      const tried: string[] = [];
      const result = await runWithModelFallback({
        cfg: {},
        provider: "anthropic",
        model: "flag-a",
        agentDir,
        run: async (provider, model) => {
          tried.push(`${provider}/${model}`);
          return "served";
        },
      });
      expect(result.result).toBe("served");
      expect(tried).toEqual(["anthropic/flag-a"]);
    });
  });
});
