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
import { resolveAgentModelFallbacksOverride } from "../../agents/agent-scope.js";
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

/**
 * TODAY's answer for a job that names no model (the production sweep,
 * private-repo/1p/plans/routable-model-lists/sections/06-production-sweep.md,
 * surprise 1): its first model comes from the router asked with no agent, task
 * or job, so neither its agent's own models nor a rule for jobs decides it,
 * while its fallbacks come from the agent's own models (run.ts hands the walk
 * `resolveAgentModelFallbacksOverride`). The decision "Does a scheduled job
 * follow its agent's models and the rules for jobs?" may change this; that
 * change edits this test on purpose.
 */
describe("a scheduled job with no model of its own, today", () => {
  it("starts on the Default order, though a rule for its agent and a rule for jobs both match it", async () => {
    freshStore();
    writeRoutingTable({
      rules: [
        { id: "jobs", when: [{ provider: "task", value: "job" }], use: { models: [B] } },
        { id: "agent-main", when: [{ provider: "agent", value: "main" }], use: { models: [B, A] } },
      ],
      default: { models: [A] },
    });
    const result = await resolveCronModelSelection({
      cfg: {} as PlayerOneConfig,
      cfgWithAgentDefaults: {} as PlayerOneConfig,
      sessionEntry: {},
      payload: { kind: "agentTurn", message: "digest" } as never,
      isGmailHook: false,
    });
    expect(result.ok && `${result.provider}/${result.model}`).toBe(A);
    expect(result.ok && result.route?.source).toBe("default");
  });

  it("falls back along its agent's own models, not the Default order", () => {
    freshStore();
    writeRoutingTable({
      rules: [{ id: "agent-main", when: [{ provider: "agent", value: "main" }], use: { models: [B, A] } }],
      default: { models: [A, B] },
    });
    expect(resolveAgentModelFallbacksOverride({} as PlayerOneConfig, "main")).toEqual([A]);
  });
});

// The run's decision line names the tier that chose (agents/routing/decision-log.ts).
describe("resolveCronModelSelection says which tier decided", () => {
  const select = (overrides: { model?: string; pin?: string }) =>
    resolveCronModelSelection({
      cfg: {} as PlayerOneConfig,
      cfgWithAgentDefaults: {} as PlayerOneConfig,
      sessionEntry: overrides.pin ? { providerOverride: "player-one-dev-fake", modelOverride: overrides.pin } : {},
      payload: { kind: "agentTurn", message: "digest", ...(overrides.model ? { model: overrides.model } : {}) } as never,
      isGmailHook: false,
    });

  it("the route, the chat's pin, or the job's own model", async () => {
    freshStore();
    writeRoutingTable({ default: { models: [A] } });
    await expect(select({})).resolves.toMatchObject({ ok: true, decidedBy: "route" });
    await expect(select({ pin: "echo-64k" })).resolves.toMatchObject({ ok: true, decidedBy: "pin" });
    await expect(select({ model: B, pin: "echo-32k" })).resolves.toMatchObject({ ok: true, decidedBy: "job" });
  });
});
