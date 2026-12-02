import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resolveStoredProviderApiKey } from "./discovery-cache.js";

// Trust review of arc #774 (A-1201-11), P1-1: a `/models` discovery of Player One Provider (`providers.discover`, the
// background refresh) never resolves a Player One AI plan account's key, so the plan's real model ids are never listed
// with it. A key the operator pasted by hand (`player-one-provider:default`) is still used.

const HAND_KEY = "hand-pasted-fixture-key"; // secret-scan-ok: inert fixture
const PLAN_KEY = "plan-fixture-key"; // secret-scan-ok: inert fixture

function storeOf(profiles: AuthProfileStore["profiles"]): AuthProfileStore {
  return { version: 1, profiles };
}

describe("the stored key a discovery of Player One Provider uses", () => {
  let agentDir: string;

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "discovery-plan-key-"));
  });

  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  const resolve = (store: AuthProfileStore, onResolved?: (profileId: string) => void) =>
    resolveStoredProviderApiKey({ provider: "player-one-provider", cfg: {}, store, agentDir, onResolved });

  it("is never a plan account's key", async () => {
    const store = storeOf({
      "player-one-provider:plan-trial": { type: "api_key", provider: "player-one-provider", key: PLAN_KEY },
    });
    await expect(resolve(store)).resolves.toBeUndefined();
  });

  it("is the key the operator pasted by hand, next to a plan account", async () => {
    const resolvedFrom: string[] = [];
    const store = storeOf({
      "player-one-provider:plan-trial": { type: "api_key", provider: "player-one-provider", key: PLAN_KEY },
      "player-one-provider:default": { type: "api_key", provider: "player-one-provider", key: HAND_KEY },
    });
    store.order = { "player-one-provider": ["player-one-provider:plan-trial", "player-one-provider:default"] };
    await expect(resolve(store, (profileId) => resolvedFrom.push(profileId))).resolves.toBe(HAND_KEY);
    expect(resolvedFrom).toEqual(["player-one-provider:default"]);
  });
});
