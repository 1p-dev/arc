/**
 * Cron's model selection carries the route it took the default from, so the
 * run can resolve each attempt's thinking level from the chain entry that
 * names the model being tried (agents/thinking-resolution.ts). Fake-provider
 * ids throughout (router-testing: never a curated id).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import {
  setModelSwitch,
  setRoutingDbPathForTests,
  setSessionRoute,
  writeRoutingTable,
} from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { cronFallbacks, cronRoutingContext, cronTierDecidedBy, resolveCronModelSelection } from "./model-selection.js";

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
  // Connect the provider every route here names: the router keeps only connected providers' rows.
  upsertProvider(
    { id: "player-one-dev-fake", type: "player-one-dev-fake", enabled: true, discovery: false },
    "operator",
  );
  // A fixture provider is never used by itself (canon/fixture-providers.ts): the operator allows each fake model.
  for (const id of ["echo-32k", "echo-64k", "echo-128k"]) {
    setModelSwitch("chat", `player-one-dev-fake/${id}`, "always");
  }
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
      routingContext: {},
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
      routingContext: {},
      payload: { kind: "agentTurn", message: "digest" } as never,
      isGmailHook: false,
    });
    expect(result.ok && result.route?.thinking).toBeUndefined();
  });
});

/**
 * A scheduled job runs on its own pin, else its agent's own models and the
 * rules for scheduled jobs (Frank, 2026-11-16; the production sweep,
 * private-repo/1p/plans/routable-model-lists/sections/06-production-sweep.md,
 * surprise 1). Until then its first model came from the router asked with no
 * agent, task or job, while its fallbacks followed the agent's own models; this
 * describe pinned that answer and was changed on purpose.
 */
const FIRE = cronRoutingContext({ agentId: "main", sessionKey: "agent:main:cron:nightly", fromScheduler: true });

async function fire(overrides: Partial<Parameters<typeof resolveCronModelSelection>[0]> = {}) {
  return resolveCronModelSelection({
    cfg: {} as PlayerOneConfig,
    cfgWithAgentDefaults: {} as PlayerOneConfig,
    sessionEntry: {},
    routingContext: FIRE,
    payload: { kind: "agentTurn", message: "digest" } as never,
    isGmailHook: false,
    ...overrides,
  });
}

describe("a scheduled job with no model of its own", () => {
  it("starts on a rule for scheduled jobs, which comes before its agent's own models", async () => {
    freshStore();
    writeRoutingTable({
      rules: [
        { id: "scheduled-jobs", when: [{ provider: "scope", value: "cron" }], use: { models: [B, A] } },
        { id: "agent-main", when: [{ provider: "agent", value: "main" }], use: { models: [A] } },
      ],
      default: { models: [A] },
    });
    const result = await fire();
    expect(result.ok && `${result.provider}/${result.model}`).toBe(B);
    expect(result.ok && result.route?.matchedRuleId).toBe("scheduled-jobs");
    // The first model and the fallbacks are one answer, which run.ts hands the walk.
    expect(result.ok && result.route?.fallbacks).toEqual([A]);
  });

  it("starts on its agent's own models, and falls back along them, when no rule for jobs matches", async () => {
    freshStore();
    writeRoutingTable({
      rules: [{ id: "agent-main", when: [{ provider: "agent", value: "main" }], use: { models: [B, A] } }],
      default: { models: [A, B] },
    });
    const result = await fire();
    expect(result.ok && `${result.provider}/${result.model}`).toBe(B);
    expect(result.ok && result.route?.fallbacks).toEqual([A]);
    expect(result).toMatchObject({ ok: true, decidedBy: "route" });
  });

  it("is not served by a route set for the chat it runs in: that route is the chat's", async () => {
    freshStore();
    writeRoutingTable({ default: { models: [A] } });
    await setSessionRoute("agent:main:aa:1234", { models: [B] });
    const result = await fire({
      routingContext: cronRoutingContext({ agentId: "main", sessionKey: "agent:main:aa:1234", fromScheduler: true }),
    });
    expect(result.ok && `${result.provider}/${result.model}`).toBe(A);
    expect(result.ok && result.route?.source).toBe("default");
  });

  it("is not served by a rule for job workers, which names the workers of a multi-agent job", async () => {
    freshStore();
    writeRoutingTable({
      rules: [{ id: "job-workers", when: [{ provider: "task", value: "job" }], use: { models: [B] } }],
      default: { models: [A] },
    });
    const result = await fire();
    expect(result.ok && `${result.provider}/${result.model}`).toBe(A);
    expect(result.ok && result.route?.source).toBe("default");
  });
});

// Frank, 2026-11-16: Auto runs in channel chats and not in scheduled jobs, since a job's model should be the same
// every night. A rule or a Default order set to Auto pick serves its own first model to a job, and cron never asks
// the decision model.
describe("a scheduled job never asks Auto", () => {
  it("takes an Auto pick's own first model, as routing's answer", async () => {
    freshStore();
    writeRoutingTable({ default: { auto: true, models: [B, A] } });
    const result = await fire();
    expect(result).toMatchObject({ ok: true, decidedBy: "route" });
    expect(result.ok && `${result.provider}/${result.model}`).toBe(B);
    expect(result.ok && result.route?.autoPick).toBeDefined();
  });

  it("has no path to the decision model: nothing in cron's model choice reads Auto", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const file of ["model-selection.ts", "run.ts"]) {
      expect(fs.readFileSync(path.join(here, file), "utf8")).not.toMatch(/auto-model\//);
    }
  });
});

describe("cronRoutingContext", () => {
  it("gives a fire of the scheduler its agent and the cron scope, and no session for a chat's own route", () => {
    expect(FIRE).toMatchObject({ agentId: "main", scope: "cron" });
    expect(FIRE.sessionId).toBeUndefined();
    expect(FIRE.taskKind).toBeUndefined();
    // A job told to run in a chat is still a scheduled job to the router.
    expect(cronRoutingContext({ agentId: "main", sessionKey: "agent:main:aa:1234", fromScheduler: true }).scope).toBe(
      "cron",
    );
  });

  it("leaves a webhook's run the scope its own key carries", () => {
    expect(
      cronRoutingContext({ agentId: "main", sessionKey: "agent:main:hook:gmail:abc", fromScheduler: false }).scope,
    ).toBe("hook");
  });
});

// The run's decision line names the tier that chose (agents/routing/decision-log.ts).
describe("resolveCronModelSelection says which tier decided", () => {
  it("names the route when nothing on the job or its chat names a model", async () => {
    freshStore();
    writeRoutingTable({ default: { models: [A] } });
    const result = await resolveCronModelSelection({
      cfg: {} as PlayerOneConfig,
      cfgWithAgentDefaults: {} as PlayerOneConfig,
      sessionEntry: {},
      routingContext: {},
      payload: { kind: "agentTurn", message: "digest" } as never,
      isGmailHook: false,
    });
    expect(result).toMatchObject({ ok: true, decidedBy: "route" });
  });
});

// Frank, 2026-11-16, "first its pin if it has one", as the coordinator settled it: the job's own pin, then the pin
// of the chat it was aimed at (the operator's explicit pick for that chat), then the route; the line says which.
describe("the order before a job's route", () => {
  it("names the job's own pin, a chat's pin only on a chat the job was aimed at, and the route last", () => {
    expect(cronTierDecidedBy("run", false)).toBe("job-pin");
    expect(cronTierDecidedBy("run", true)).toBe("job-pin");
    expect(cronTierDecidedBy("session-pin", false)).toBe("job-pin");
    expect(cronTierDecidedBy("session-pin", true)).toBe("chat-pin");
    expect(cronTierDecidedBy("chain", true)).toBe("route");
  });
});

// The chain the walk gets: the route's fallbacks when the route chose the first model; when a pin chose it, the
// route's own first model leads them, so the route's head is still tried.
describe("cronFallbacks", () => {
  const route = {
    primary: { provider: "player-one-dev-fake", model: "echo-32k" },
    fallbacks: [B],
    source: "default",
  } as never;
  it("puts the route's first model ahead of its fallbacks when a pin chose the job's model", () => {
    expect(cronFallbacks({ decidedBy: "job-pin", route })).toEqual([A, B]);
    expect(cronFallbacks({ decidedBy: "chat-pin", route })).toEqual([A, B]);
  });

  it("hands the route's fallbacks alone when the route chose it, and nothing with no route", () => {
    expect(cronFallbacks({ decidedBy: "route", route })).toEqual([B]);
    expect(cronFallbacks({ decidedBy: "job-pin" })).toBeUndefined();
  });

  it("reads the rule Auto chose the chat's pin from, ahead of the route as it is now", () => {
    const own = {
      primary: { provider: "openai", model: "own" },
      fallbacks: ["openai/own-next"],
      source: "rule",
    } as never;
    expect(cronFallbacks({ decidedBy: "chat-pin", route, autoPinRoute: own })).toEqual([
      "openai/own",
      "openai/own-next",
    ]);
  });
});
