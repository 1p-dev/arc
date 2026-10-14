/**
 * Cron's model selection carries the route it took the default from, so the
 * run can resolve each attempt's thinking level from the chain entry that
 * names the model being tried (agents/thinking-resolution.ts). Fake-provider
 * ids throughout (router-testing: never a curated id).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveCronModelSelection } from "./model-selection.js";

const A = "player-one-dev-fake/echo-32k";
const B = "player-one-dev-fake/echo-64k";

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
});

function freshStore(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-model-route-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
}

describe("resolveCronModelSelection carries the route", () => {
  it("returns the default chain's per-entry thinking levels beside the model", async () => {
    freshStore();
    writeRoutingTable({ default: { models: [`${A}[low]`, `${B}[medium]`] } });
    const result = await resolveCronModelSelection({
      cfg: {} as PlayerOneConfig,
      cfgWithAgentDefaults: {} as PlayerOneConfig,
      sessionEntry: {},
      payload: { kind: "agentTurn", message: "digest" } as never,
      isGmailHook: false,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(`${result.provider}/${result.model}`).toBe(A);
    expect(result.route?.fallbacks).toEqual([B]);
    expect(result.route?.thinking).toEqual({ [A]: "low", [B]: "medium" });
  });

  it("carries a route with no levels as no map", async () => {
    freshStore();
    writeRoutingTable({ default: { models: [A] } });
    const result = await resolveCronModelSelection({
      cfg: {} as PlayerOneConfig,
      cfgWithAgentDefaults: {} as PlayerOneConfig,
      sessionEntry: {},
      payload: { kind: "agentTurn", message: "digest" } as never,
      isGmailHook: false,
    });
    expect(result.ok && result.route?.thinking).toBeUndefined();
  });
});
