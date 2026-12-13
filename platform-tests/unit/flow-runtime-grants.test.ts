/**
 * Characterisation pins for the two grant registries (chunk 17, series 17h).
 *
 * A compiled flow artifact runs OUT of process and calls back into the runtime
 * over the local bridge. A grant is what authorises those calls: which methods,
 * which run or provider, which agents, and how many. Between them these two
 * modules are the whole authorisation surface of that bridge, and nothing
 * named either validator before this suite -- only `createFlowRuntimeGrant`
 * appeared, incidentally, in a runtime test.
 *
 * Every refusal below is a status code the bridge returns to the artifact, so
 * the codes are contract, not detail: 401 says "get a new grant", 403 says
 * "this grant will never allow that", 429 and 413 say "within budget, not this
 * call".
 *
 * Subjects: `runtime/src/flowdown/runtime/grants.ts` and
 * `runtime/src/flowdown/runtime/provider-grants.ts`; plugin modules reach the
 * minting half through the `player-one/plugin-sdk/player-one-flowdown` seam, and both
 * registries live on process-wide slots so the bridge validates what the
 * artifact runner minted.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFlowRuntimeGrant,
  revokeFlowRuntimeGrant,
  validateFlowRuntimeGrant,
} from "../../runtime/src/flowdown/runtime/grants.js";
import {
  createFlowProviderGrant,
  FLOW_PROVIDER_ALLOWED_METHODS,
  revokeFlowProviderGrant,
  validateFlowProviderGrant,
} from "../../runtime/src/flowdown/runtime/provider-grants.js";

const START = new Date("2026-08-30T00:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

const run = (overrides: Record<string, unknown> = {}) =>
  ({ id: "run_1", flowName: "demo", agentId: "worker", ...overrides }) as never;

const provider = (overrides: Record<string, unknown> = {}) =>
  ({ id: "prov_1", name: "stripe", workspaceId: "main", ...overrides }) as never;

describe("createFlowRuntimeGrant", () => {
  it("mints a prefixed id and expires an hour out by default", () => {
    const grant = createFlowRuntimeGrant(run());
    expect(grant.id).toMatch(/^grant_[0-9a-f]{32}$/);
    expect(grant.expiresAt).toBe(START.getTime() + 60 * 60_000);
    expect(grant.usage.agentCalls).toBe(0);
  });

  it("derives the expiry from maxRuntimeMinutes, not from a separate clock", () => {
    const grant = createFlowRuntimeGrant(run(), { limits: { maxRuntimeMinutes: 5 } });
    expect(grant.expiresAt).toBe(START.getTime() + 5 * 60_000);
  });

  it("lets the run's own agent and the raw-LLM agent through by default", () => {
    // A flow calls its own agent, and `passthrough` is the raw-LLM path every
    // flow may use. Anything else has to be named explicitly.
    const grant = createFlowRuntimeGrant(run({ agentId: "worker" }));
    expect([...grant.agents].sort()).toEqual(["passthrough", "worker"]);
  });

  it("falls back to main when the run has no agent", () => {
    expect([...createFlowRuntimeGrant(run({ agentId: "" })).agents].sort()).toEqual(["main", "passthrough"]);
  });

  it("adds the agents a build's FLOW.md declares to the run's own agent and passthrough (#919)", () => {
    // Acceptance runs as passthrough and production as main; the declared
    // agents are granted to both, and neither identity is lost.
    const acceptance = createFlowRuntimeGrant(run({ agentId: "passthrough" }), { runtimeAgents: ["zz-reviewer"] });
    expect([...acceptance.agents].sort()).toEqual(["passthrough", "zz-reviewer"]);
    const production = createFlowRuntimeGrant(run({ agentId: "main" }), { runtimeAgents: ["zz-reviewer"] });
    expect([...production.agents].sort()).toEqual(["main", "passthrough", "zz-reviewer"]);
  });

  it("adds declared agents on top of an explicit agent list instead of replacing it", () => {
    const grant = createFlowRuntimeGrant(run(), { agents: ["only-this"], runtimeAgents: ["zz-reviewer"] });
    expect([...grant.agents].sort()).toEqual(["only-this", "zz-reviewer"]);
  });

  it("merges partial limits over the defaults rather than replacing them", () => {
    const grant = createFlowRuntimeGrant(run(), { limits: { maxAgentCalls: 2 } });
    expect(grant.limits).toMatchObject({
      maxAgentCalls: 2,
      maxRuntimeMinutes: 60,
      maxPromptChars: 200_000,
      maxResultBytes: 1_000_000,
    });
  });
});

describe("validateFlowRuntimeGrant refuses with the code the bridge returns", () => {
  const call = (grantId: string, method: string, payload: Record<string, unknown> = {}) =>
    validateFlowRuntimeGrant({ grantId, method, payload });

  it("401 for a grant it has never seen", () => {
    expect(call("nope", "flow.runtime.log", { runId: "run_1" })).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it("401 once the grant has expired, and the expired grant is dropped", () => {
    const grant = createFlowRuntimeGrant(run(), { expiresInMs: 1_000 });
    expect(call(grant.id, "flow.runtime.log", { runId: "run_1" }).ok).toBe(true);
    vi.setSystemTime(new Date(START.getTime() + 1_001));
    const expired = call(grant.id, "flow.runtime.log", { runId: "run_1" });
    expect(expired).toMatchObject({ ok: false, status: 401 });
    // Dropped, not merely refused: the second attempt cannot distinguish it
    // from a grant that never existed.
    expect(call(grant.id, "flow.runtime.log", { runId: "run_1" })).toMatchObject({ status: 401 });
  });

  it("403 for a method the grant does not carry, and names it", () => {
    const grant = createFlowRuntimeGrant(run(), { allowedMethods: ["flow.runtime.log"] });
    const refused = call(grant.id, "flow.runtime.callAgent", { runId: "run_1" });
    expect(refused).toMatchObject({ ok: false, status: 403 });
    expect(!refused.ok && refused.message).toContain("flow.runtime.callAgent");
  });

  it("403 when the payload names another run, or no run at all", () => {
    const grant = createFlowRuntimeGrant(run());
    expect(call(grant.id, "flow.runtime.log", { runId: "run_2" })).toMatchObject({ status: 403 });
    // A missing or non-string runId is a mismatch, not a pass.
    expect(call(grant.id, "flow.runtime.log", {})).toMatchObject({ status: 403 });
    expect(call(grant.id, "flow.runtime.log", { runId: 7 })).toMatchObject({ status: 403 });
  });

  it("revokeFlowRuntimeGrant makes the grant unknown again", () => {
    const grant = createFlowRuntimeGrant(run());
    revokeFlowRuntimeGrant(grant.id);
    expect(call(grant.id, "flow.runtime.log", { runId: "run_1" })).toMatchObject({ status: 401 });
  });
});

describe("callAgent is the metered method", () => {
  const callAgent = (grantId: string, payload: Record<string, unknown> = {}) =>
    validateFlowRuntimeGrant({
      grantId,
      method: "flow.runtime.callAgent",
      payload: { runId: "run_1", ...payload },
    });

  it("403 for an agent the grant does not list", () => {
    const grant = createFlowRuntimeGrant(run());
    const refused = callAgent(grant.id, { agentId: "someone-else" });
    expect(refused).toMatchObject({ status: 403 });
    expect(!refused.ok && refused.message).toContain("someone-else");
  });

  it("admits a declared agent, and tells a flow calling an undeclared one how to fix it (#919)", () => {
    const grant = createFlowRuntimeGrant(run(), { runtimeAgents: ["zz-reviewer"] });
    expect(callAgent(grant.id, { agentId: "zz-reviewer" }).ok).toBe(true);
    const refused = callAgent(grant.id, { agentId: "stranger" });
    expect(refused).toMatchObject({ ok: false, status: 403 });
    const message = !refused.ok ? refused.message : "";
    expect(message).toMatch(/^runtime grant does not allow agent stranger\./);
    expect(message).toContain("`agent:stranger`");
    expect(message).toContain("omit agentId");
  });

  it("attributes a refused agent call to the grant's own run, and nothing it was merely told (#919)", () => {
    // The bridge writes the refusal onto this run. It must be the run the grant
    // belongs to: a payload naming another run is a mismatch, not a refusal to
    // record against whatever run the caller named.
    const grant = createFlowRuntimeGrant(run());
    expect(callAgent(grant.id, { agentId: "stranger" })).toMatchObject({
      refusal: { runId: "run_1", method: "flow.runtime.callAgent", agentId: "stranger" },
    });
    const mismatch = validateFlowRuntimeGrant({
      grantId: grant.id,
      method: "flow.runtime.callAgent",
      payload: { runId: "run_2", agentId: "stranger" },
    });
    expect(mismatch).toMatchObject({ ok: false, status: 403 });
    expect(mismatch).not.toHaveProperty("refusal");
    expect(
      validateFlowRuntimeGrant({
        grantId: "nope",
        method: "flow.runtime.callAgent",
        payload: { runId: "run_1", agentId: "stranger" },
      }),
    ).not.toHaveProperty("refusal");
  });

  it("VALIDATION CONSUMES A CALL: it is a meter read, not a pure check", () => {
    // Non-obvious and load-bearing: a caller that validates twice has spent
    // two of its calls, and the bridge relies on exactly that to meter.
    const grant = createFlowRuntimeGrant(run(), { limits: { maxAgentCalls: 2 } });
    expect(callAgent(grant.id).ok).toBe(true);
    expect(grant.usage.agentCalls).toBe(1);
    expect(callAgent(grant.id).ok).toBe(true);
    expect(grant.usage.agentCalls).toBe(2);
    expect(callAgent(grant.id)).toMatchObject({ ok: false, status: 429 });
    // A refusal does NOT consume one.
    expect(grant.usage.agentCalls).toBe(2);
  });

  it("413 for an oversized prompt, and the rejected call is not charged", () => {
    const grant = createFlowRuntimeGrant(run(), { limits: { maxPromptChars: 10 } });
    expect(callAgent(grant.id, { prompt: "x".repeat(11) })).toMatchObject({
      ok: false,
      status: 413,
    });
    expect(grant.usage.agentCalls).toBe(0);
    // The boundary itself is allowed.
    expect(callAgent(grant.id, { prompt: "x".repeat(10) }).ok).toBe(true);
  });

  it("does not meter the other methods", () => {
    const grant = createFlowRuntimeGrant(run());
    validateFlowRuntimeGrant({
      grantId: grant.id,
      method: "flow.runtime.log",
      payload: { runId: "run_1" },
    });
    expect(grant.usage.agentCalls).toBe(0);
  });

  it("413 for a saveResult payload over the byte limit, measured as JSON", () => {
    const grant = createFlowRuntimeGrant(run(), { limits: { maxResultBytes: 20 } });
    const ok = validateFlowRuntimeGrant({
      grantId: grant.id,
      method: "flow.runtime.saveResult",
      payload: { runId: "run_1", result: { a: 1 } },
    });
    expect(ok.ok).toBe(true);
    const tooBig = validateFlowRuntimeGrant({
      grantId: grant.id,
      method: "flow.runtime.saveResult",
      payload: { runId: "run_1", result: { a: "x".repeat(50) } },
    });
    expect(tooBig).toMatchObject({ ok: false, status: 413 });
  });
});

describe("askAgent honours the run's grant on non-owner-triggered runs (S1-19a)", () => {
  const askAgent = (grantId: string, payload: Record<string, unknown> = {}) =>
    validateFlowRuntimeGrant({
      grantId,
      method: "flow.runtime.askAgent",
      payload: { runId: "run_1", ...payload },
    });

  it("refuses undeclared agents, enforces maxAgentCalls, and enforces maxPromptChars on webhook-triggered runs", () => {
    const grant = createFlowRuntimeGrant(
      run({
        agentId: "support",
        triggeredBy: { kind: "webhook", ref: "wh_1" },
      }),
      { limits: { maxAgentCalls: 1, maxPromptChars: 12 }, runtimeAgents: ["reviewer"] },
    );
    expect(grant.enforceAskAgentGrant).toBe(true);

    const refusedAgent = askAgent(grant.id, { agent: "main", prompt: "hi" });
    expect(refusedAgent).toMatchObject({
      ok: false,
      status: 403,
      refusal: { runId: "run_1", method: "flow.runtime.askAgent", agentId: "main" },
    });
    expect(grant.usage.agentCalls).toBe(0);

    const oversized = askAgent(grant.id, { agent: "reviewer", prompt: "x".repeat(13) });
    expect(oversized).toMatchObject({ ok: false, status: 413 });
    expect(grant.usage.agentCalls).toBe(0);

    const allowed = askAgent(grant.id, { agent: "reviewer", prompt: "x".repeat(12) });
    expect(allowed.ok).toBe(true);
    expect(grant.usage.agentCalls).toBe(1);

    const limited = askAgent(grant.id, { agent: "reviewer", prompt: "ok" });
    expect(limited).toMatchObject({ ok: false, status: 429 });
    expect(grant.usage.agentCalls).toBe(1);
  });

  it("enforces the grant on channel/email trigger subscriptions while keeping owner manual and cron runs open", () => {
    const channelGrant = createFlowRuntimeGrant(
      run({
        agentId: "support",
        triggeredBy: { kind: "trigger", ref: "sub_chan" },
        inputs: { trigger: { type: "channel.message" } },
      }),
    );
    expect(channelGrant.enforceAskAgentGrant).toBe(true);
    expect(askAgent(channelGrant.id, { agent: "main", prompt: "hi" })).toMatchObject({ ok: false, status: 403 });

    const emailGrant = createFlowRuntimeGrant(
      run({
        agentId: "support",
        triggeredBy: { kind: "trigger", ref: "sub_mail" },
        inputs: { trigger: { type: "email.message" } },
      }),
    );
    expect(emailGrant.enforceAskAgentGrant).toBe(true);
    expect(askAgent(emailGrant.id, { agent: "main", prompt: "hi" })).toMatchObject({ ok: false, status: 403 });

    const ownerManualGrant = createFlowRuntimeGrant(
      run({
        agentId: "support",
        triggeredBy: { kind: "manual", ref: "flow.runs.start" },
      }),
      { limits: { maxAgentCalls: 1, maxPromptChars: 5 } },
    );
    expect(ownerManualGrant.enforceAskAgentGrant).toBe(false);
    expect(askAgent(ownerManualGrant.id, { agent: "main", prompt: "longer prompt for owner" }).ok).toBe(true);

    const ownerCronGrant = createFlowRuntimeGrant(
      run({
        agentId: "support",
        triggeredBy: { kind: "trigger", ref: "sub_cron" },
        inputs: { trigger: { type: "cron" } },
      }),
    );
    expect(ownerCronGrant.enforceAskAgentGrant).toBe(false);
    expect(askAgent(ownerCronGrant.id, { agent: "main", prompt: "cron run" }).ok).toBe(true);
  });
});

describe("provider grants", () => {
  it("advertises exactly the seven provider methods, frozen", () => {
    expect([...FLOW_PROVIDER_ALLOWED_METHODS]).toEqual([
      "flow.events.emit",
      "flow.providerState.get",
      "flow.providerState.set",
      "flow.providerState.delete",
      "flow.provider.credentials.request",
      "flow.provider.credentials.use",
      "flow.provider.credentials.release",
    ]);
    expect(Object.isFrozen(FLOW_PROVIDER_ALLOWED_METHODS)).toBe(true);
  });

  it("mints a prefixed id carrying the provider's identity, an hour out", () => {
    const grant = createFlowProviderGrant(provider());
    expect(grant.id).toMatch(/^provider_grant_[0-9a-f]{32}$/);
    expect(grant).toMatchObject({ providerId: "prov_1", providerName: "stripe", workspaceId: "main" });
    expect(grant.expiresAt).toBe(START.getTime() + 60 * 60_000);
  });

  it("401 unknown, 401 expired, 403 wrong method, 403 wrong provider", () => {
    const grant = createFlowProviderGrant(provider());
    const call = (id: string, method: string, payload: Record<string, unknown>) =>
      validateFlowProviderGrant({ grantId: id, method, payload });

    expect(call("nope", "flow.events.emit", { providerId: "prov_1" })).toMatchObject({
      status: 401,
    });
    expect(call(grant.id, "flow.runtime.log", { providerId: "prov_1" })).toMatchObject({
      status: 403,
    });
    expect(call(grant.id, "flow.events.emit", { providerId: "prov_2" })).toMatchObject({
      status: 403,
    });
    expect(call(grant.id, "flow.events.emit", {})).toMatchObject({ status: 403 });
    expect(call(grant.id, "flow.events.emit", { providerId: "prov_1" }).ok).toBe(true);

    vi.setSystemTime(new Date(START.getTime() + 60 * 60_000 + 1));
    expect(call(grant.id, "flow.events.emit", { providerId: "prov_1" })).toMatchObject({
      status: 401,
    });
  });

  it("revokeFlowProviderGrant makes it unknown again", () => {
    const grant = createFlowProviderGrant(provider());
    revokeFlowProviderGrant(grant.id);
    expect(
      validateFlowProviderGrant({
        grantId: grant.id,
        method: "flow.events.emit",
        payload: { providerId: "prov_1" },
      }),
    ).toMatchObject({ status: 401 });
  });

  it("sweeps expired grants on the next create, not only on validate", () => {
    const doomed = createFlowProviderGrant(provider(), { expiresInMs: 1_000 });
    vi.setSystemTime(new Date(START.getTime() + 1_001));
    createFlowProviderGrant(provider({ id: "prov_2" }));
    expect(
      validateFlowProviderGrant({
        grantId: doomed.id,
        method: "flow.events.emit",
        payload: { providerId: "prov_1" },
      }),
    ).toMatchObject({ status: 401 });
  });
});
