import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __testing,
  JOB_SUBAGENTS_MODEL_IGNORED_EVT,
  KIND_ROUTE_DECISION_EVT,
  logJobIgnoresSubagentsModel,
  logKindRouteDecision,
  logModelRouteDecision,
  MODEL_ROUTE_DECISION_EVT,
  modelRouteDecisionFields,
} from "./decision-log.js";
import type { KindRow } from "./kind-resolver.js";
import type { ResolvedRoute } from "./router.js";

// One line for each model decision (production sweep, phase 1): what a run
// starts on and what decided it, so "why did it use X?" is in the log.

let lines: string[] = [];

beforeEach(() => {
  lines = [];
  const push = (line: string) => lines.push(line);
  __testing.setBaseForTest({ info: push, warn: push, error: push });
});

afterEach(() => {
  __testing.setBaseForTest(undefined);
});

const ruleRoute: ResolvedRoute = {
  primary: { provider: "anthropic", model: "claude-opus-5" },
  fallbacks: ["openai/gpt-6"],
  source: "rule",
  matchedRuleId: "agent-main",
  dropped: [
    { ref: "openai/gpt-5", reason: "account_not_routable", wasPrimary: true },
    { ref: "xai/grok-5", reason: "account_not_routable" },
    { ref: "google/gemini-3", reason: "operator_ignored" },
  ],
};

describe("the model decision line", () => {
  it("names the route's tier and rule, and counts what it passed over by reason", () => {
    expect(
      modelRouteDecisionFields({
        path: "turn",
        session: "agent:main:aa:5208330e",
        agent: "main",
        run: "run-1",
        model: { provider: "anthropic", model: "claude-opus-5" },
        by: "route",
        route: ruleRoute,
      }),
    ).toEqual({
      evt: MODEL_ROUTE_DECISION_EVT,
      session: "agent:main:aa:5208330e",
      run: "run-1",
      path: "turn",
      agent: "main",
      model: "anthropic/claude-opus-5",
      by: "route",
      route: "rule",
      rule: "agent-main",
      passed: 3,
      passedWhy: "account_not_routable:2,operator_ignored:1",
    });
  });

  it("says who pinned the chat, names the pin as routed, and records what routing would have picked", () => {
    const fields = modelRouteDecisionFields({
      path: "channel",
      session: "agent:main:telegram:direct:1",
      model: { provider: "openai", model: "gpt-6" },
      by: "pin",
      pinBy: "auto",
      route: ruleRoute,
    });
    expect(fields).toMatchObject({
      by: "pin",
      pinBy: "auto",
      model: "openai/gpt-6",
      routed: "openai/gpt-6",
      routeWouldPick: "anthropic/claude-opus-5",
    });

    logModelRouteDecision({
      path: "turn",
      session: "agent:main:aa:5208330e",
      agent: "main",
      model: { provider: "anthropic", model: "claude-sonnet-5-5" },
      by: "pin",
      pinBy: "agent",
      route: ruleRoute,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("by=pin");
    expect(lines[0]).toContain("pinBy=agent");
    expect(lines[0]).toContain("model=anthropic/claude-sonnet-5-5");
    expect(lines[0]).toContain("routed=anthropic/claude-sonnet-5-5");
    expect(lines[0]).toContain("routeWouldPick=anthropic/claude-opus-5");
  });

  it("omits routeWouldPick when a pin matches the route primary, and covers job-pin, chat-pin, and non-pin overrides", () => {
    const sameAsRoute = modelRouteDecisionFields({
      path: "turn",
      model: { provider: "anthropic", model: "claude-opus-5" },
      by: "pin",
      pinBy: "you",
      route: ruleRoute,
    });
    expect(sameAsRoute).toMatchObject({
      by: "pin",
      pinBy: "you",
      routed: "anthropic/claude-opus-5",
    });
    expect(sameAsRoute).not.toHaveProperty("routeWouldPick");

    for (const by of ["job-pin", "chat-pin"] as const) {
      const pinned = modelRouteDecisionFields({
        path: "job",
        job: "job-1",
        model: { provider: "openai", model: "gpt-6" },
        by,
        ...(by === "chat-pin" ? { pinBy: "you" as const } : {}),
        route: ruleRoute,
      });
      expect(pinned).toMatchObject({
        by,
        routed: "openai/gpt-6",
        routeWouldPick: "anthropic/claude-opus-5",
      });
    }

    const callerOverride = modelRouteDecisionFields({
      path: "turn",
      model: { provider: "openai", model: "gpt-6" },
      by: "caller",
      route: ruleRoute,
    });
    expect(callerOverride).toMatchObject({
      by: "caller",
      model: "openai/gpt-6",
      routeWouldPick: "anthropic/claude-opus-5",
    });
    expect(callerOverride).not.toHaveProperty("routed");
  });

  it("names the route's first choice on a line the route decided, when the run starts on a later one", () => {
    logModelRouteDecision({
      path: "turn",
      model: { provider: "openai", model: "gpt-6" },
      by: "route",
      route: ruleRoute,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("by=route");
    expect(lines[0]).toContain("model=openai/gpt-6");
    expect(lines[0]).toContain("routeWouldPick=anthropic/claude-opus-5");
    expect(lines[0]).not.toContain("routed=");
  });

  it("names the stored pin a turn moved off a superseded model, beside the model that ran and the router's own pick", () => {
    const fields = modelRouteDecisionFields({
      path: "turn",
      model: { provider: "anthropic", model: "claude-sonnet-5-5" },
      by: "pin",
      pinBy: "you",
      pinFrom: "anthropic/claude-sonnet-4-20250514",
      route: ruleRoute,
    });
    expect(fields).toMatchObject({
      model: "anthropic/claude-sonnet-5-5",
      by: "pin",
      pinFrom: "anthropic/claude-sonnet-4-20250514",
      routed: "anthropic/claude-sonnet-5-5",
      routeWouldPick: "anthropic/claude-opus-5",
    });
  });

  it("says on the rendered line that an operator's pin overrode the router's pick", () => {
    logModelRouteDecision({
      path: "turn",
      model: { provider: "xai", model: "grok-5" },
      by: "pin",
      pinBy: "you",
      route: ruleRoute,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("model=xai/grok-5");
    expect(lines[0]).toContain("routed=xai/grok-5");
    expect(lines[0]).toContain("routeWouldPick=anthropic/claude-opus-5");
    expect(lines[0]).not.toContain("(overridden)");
  });

  it("has no pinFrom when the pin did not move", () => {
    const fields = modelRouteDecisionFields({
      path: "turn",
      model: { provider: "openai", model: "gpt-6" },
      by: "pin",
      pinBy: "you",
    });
    expect(fields).not.toHaveProperty("pinFrom");
  });

  it("logs a named account by its redacted id, never its name", () => {
    const fields = modelRouteDecisionFields({
      path: "turn",
      model: { provider: "openai", model: "gpt-6" },
      by: "pin",
      pinBy: "you",
      account: "openai:person@example.com",
    });
    expect(String(fields.account)).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(JSON.stringify(fields)).not.toContain("example.com");
  });

  it("says none when nothing names a model, and drops pinBy for anything but a pin", () => {
    const fields = modelRouteDecisionFields({ path: "job", job: "job-1", model: undefined, by: "route", pinBy: "you" });
    expect(fields.model).toBe("none");
    expect(fields).not.toHaveProperty("pinBy");
    expect(fields.passed).toBe(0);
  });

  it("fires once per call, tagged, at info", () => {
    logModelRouteDecision({
      path: "job",
      job: "8e1f0c2a-0000-4000-8000-000000000000",
      session: "cron:nightly:run:1",
      agent: "main",
      model: { provider: "anthropic", model: "claude-opus-5" },
      by: "job-pin",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^\[model-route\] lvl=info evt=model-route-decision job=8e1f0c2a session=cron:nightly:run:1 /,
    );
    expect(lines[0]).toContain("agent=main");
    expect(lines[0]).toContain("by=job-pin");
  });

  it("records pool and poolSource on the [model-route] line when the route carries pool metadata", () => {
    const projectPoolRoute: ResolvedRoute = {
      ...ruleRoute,
      poolId: "g1",
      poolName: "G1",
      poolSource: "project",
    };
    const fields = modelRouteDecisionFields({
      path: "turn",
      session: "agent:local-lead:subagent:a2a-1",
      agent: "local-lead",
      model: { provider: "anthropic", model: "claude-opus-5" },
      by: "route",
      route: projectPoolRoute,
    });
    expect(fields).toMatchObject({ pool: "g1", poolSource: "project" });

    logModelRouteDecision({
      path: "turn",
      session: "agent:local-lead:subagent:a2a-1",
      agent: "local-lead",
      model: { provider: "anthropic", model: "claude-opus-5" },
      by: "route",
      route: projectPoolRoute,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("pool=g1");
    expect(lines[0]).toContain("poolSource=project");

    // When activePool was not materialized in account_pools, poolSource="default" still logs pool=default.
    const defaultImplicit = modelRouteDecisionFields({
      path: "turn",
      model: { provider: "anthropic", model: "claude-opus-5" },
      by: "route",
      route: { ...ruleRoute, poolSource: "default" },
    });
    expect(defaultImplicit).toMatchObject({ pool: "default", poolSource: "default" });
  });
});

describe("the kind decision line", () => {
  const row = (key: string): KindRow => ({ key, provider: key.split("/")[0] ?? key, tier: 1 });
  const order = {
    candidates: [row("brave"), row("tavily")],
    passedOver: [{ row: row("exa"), drop: "model_off" as const }],
  };

  it("names the kind, its first row and what it passed over", () => {
    logKindRouteDecision("web-search", order);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`evt=${KIND_ROUTE_DECISION_EVT}`);
    expect(lines[0]).toContain("kind=web-search");
    expect(lines[0]).toContain("first=brave");
    expect(lines[0]).toContain("candidates=2");
    expect(lines[0]).toContain("passedWhy=model_off:1");
    expect(lines[0]).not.toContain("sig=");
  });

  it("logs an unchanged order once, and again when it changes", () => {
    logKindRouteDecision("web-search", order);
    logKindRouteDecision("web-search", order);
    logKindRouteDecision("web-search", { candidates: [row("tavily")], passedOver: order.passedOver });
    logKindRouteDecision("judgement", order);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("first=tavily");
    expect(lines[2]).toContain("kind=judgement");
  });

  it("says none when nothing can serve", () => {
    logKindRouteDecision("embedding", { candidates: [], passedOver: [] });
    expect(lines[0]).toContain("first=none");
  });
});

// Frank, 2026-11-16: subagents.model no longer chooses a scheduled job's model, and the job says so once.
describe("a scheduled job that no longer takes subagents.model", () => {
  it("logs one line per job per process, naming the job and the setting", () => {
    logJobIgnoresSubagentsModel({ job: "nightly", agent: "main", setting: "ollama/llama3.2:3b" });
    logJobIgnoresSubagentsModel({ job: "nightly", agent: "main", setting: "ollama/llama3.2:3b" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`evt=${JOB_SUBAGENTS_MODEL_IGNORED_EVT}`);
    expect(lines[0]).toContain("job=nightly");
    expect(lines[0]).toContain("setting=ollama/llama3.2:3b");
    logJobIgnoresSubagentsModel({ job: "weekly", agent: "main", setting: "ollama/llama3.2:3b" });
    expect(lines).toHaveLength(2);
  });
});
