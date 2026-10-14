/**
 * A queued messaging run resolves each attempt's thinking level from the
 * inputs it carries (`run.attemptThinking`): the chain entry for the model
 * being tried wins over the defaults, the chat's own level wins over the
 * entry, and a run without the inputs keeps the one level it was given.
 * Fake-provider ids (router-testing: never a curated id); the fake provider
 * is uncurated, so its levels are the base list and its default is "off".
 */
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  buildEmbeddedRunBaseParams,
  resolveProviderScopedAuthProfile,
  resolveRunAttemptThinkLevel,
} from "./agent-runner-utils.js";
import type { FollowupRun } from "./queue.js";

const PROVIDER = "player-one-dev-fake";
const A = `${PROVIDER}/echo-32k`;
const B = `${PROVIDER}/echo-64k`;

function makeRun(overrides: Partial<FollowupRun["run"]> = {}): FollowupRun["run"] {
  return {
    sessionId: "session-1",
    agentId: "agent-1",
    config: {} as PlayerOneConfig,
    provider: PROVIDER,
    model: "echo-32k",
    agentDir: "/tmp/agent",
    sessionKey: "agent:agent-1:main",
    sessionFile: "/tmp/session.json",
    workspaceDir: "/tmp/workspace",
    skillsSnapshot: [],
    thinkLevel: "medium",
    timeoutMs: 60_000,
    blockReplyBreak: "message_end",
    ...overrides,
  } as unknown as FollowupRun["run"];
}

const route = { source: "rule", matchedRuleId: "tiers", thinking: { [A]: "low", [B]: "high" } } as const;

describe("resolveRunAttemptThinkLevel", () => {
  it("keeps the run's single level when it carries no attempt inputs", () => {
    expect(resolveRunAttemptThinkLevel(makeRun(), PROVIDER, "echo-64k")).toBe("medium");
  });

  it("resolves each candidate's own entry level", () => {
    const run = makeRun({ attemptThinking: { route } });
    expect(resolveRunAttemptThinkLevel(run, PROVIDER, "echo-32k")).toBe("low");
    expect(resolveRunAttemptThinkLevel(run, PROVIDER, "echo-64k")).toBe("high");
    // A candidate with no entry falls through to the defaults (the fake
    // provider's catalogue default is off).
    expect(resolveRunAttemptThinkLevel(run, PROVIDER, "echo-128k")).toBe("off");
  });

  it("lets the chat's own level win over every entry it is pinned against", () => {
    const run = makeRun({ attemptThinking: { route, session: "minimal" } });
    expect(resolveRunAttemptThinkLevel(run, PROVIDER, "echo-32k")).toBe("minimal");
    expect(resolveRunAttemptThinkLevel(run, PROVIDER, "echo-64k")).toBe("minimal");
  });

  it("resolves a candidate serving in place of the requested model from its own defaults", () => {
    // The live fault of 2026-09-15: the requested model's entry said medium,
    // every turn fell back, and the model that answered ran at medium instead
    // of the high its own configured default names.
    const cfg = {
      agents: { defaults: { models: { [B]: { params: { thinking: "high" } } } } },
    } as unknown as PlayerOneConfig;
    const run = makeRun({
      config: cfg,
      attemptThinking: {
        route: { source: "rule", thinking: { [A]: "medium" } },
        session: "medium",
        requestedModel: { provider: PROVIDER, model: "echo-32k" },
      },
    });
    expect(resolveRunAttemptThinkLevel(run, PROVIDER, "echo-32k")).toBe("medium");
    expect(resolveRunAttemptThinkLevel(run, PROVIDER, "echo-64k")).toBe("high");
  });

  it("keeps a same-provider pin only for the pinned model id", () => {
    const run = makeRun({
      attemptThinking: {
        route,
        session: "minimal",
        requestedModel: { provider: PROVIDER, model: "echo-32k" },
      },
    });
    expect(resolveRunAttemptThinkLevel(run, PROVIDER, "echo-32k")).toBe("minimal");
    // Same provider, different model id: the pin does not travel.
    expect(resolveRunAttemptThinkLevel(run, PROVIDER, "echo-64k")).toBe("high");
  });

  it("changes nothing for a turn that never falls back", () => {
    const pinned = { provider: PROVIDER, model: "echo-32k" };
    const withGate = makeRun({ attemptThinking: { route, session: "minimal", requestedModel: pinned } });
    const withoutGate = makeRun({ attemptThinking: { route, session: "minimal" } });
    expect(resolveRunAttemptThinkLevel(withGate, PROVIDER, "echo-32k")).toBe(
      resolveRunAttemptThinkLevel(withoutGate, PROVIDER, "echo-32k"),
    );
  });

  it("feeds the embedded run params per candidate", () => {
    const run = makeRun({ attemptThinking: { route } });
    const authProfile = resolveProviderScopedAuthProfile({
      provider: PROVIDER,
      primaryProvider: PROVIDER,
      authProfileId: undefined,
      authProfileIdSource: undefined,
    });
    const primary = buildEmbeddedRunBaseParams({ run, provider: PROVIDER, model: "echo-32k", runId: "r", authProfile });
    const fallback = buildEmbeddedRunBaseParams({
      run,
      provider: PROVIDER,
      model: "echo-64k",
      runId: "r",
      authProfile,
    });
    expect(primary.thinkLevel).toBe("low");
    expect(fallback.thinkLevel).toBe("high");
  });
});
