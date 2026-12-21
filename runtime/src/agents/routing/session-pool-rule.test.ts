import { describe, expect, it, vi } from "vitest";
import type { ProjectPoolPolicyReadResult } from "../../projects/pool-read.js";
import type { AgentPoolReadResult } from "./pools-store.js";
import {
  effectiveAllowedPoolsForProject,
  resolveSessionPoolChoice,
  type SessionPoolChoiceDeps,
  type SessionPoolIgnoredEvent,
} from "./session-pool-rule.js";

function makeDeps(overrides?: {
  projects?: Record<string, ProjectPoolPolicyReadResult>;
  agents?: Record<string, AgentPoolReadResult>;
  fenceSeen?: boolean;
  onPoolIgnored?: (event: SessionPoolIgnoredEvent) => void;
}): SessionPoolChoiceDeps {
  const projects = overrides?.projects ?? {};
  const agents = overrides?.agents ?? {};
  return {
    readProjectPoolPolicyStrict: (projectId) => projects[projectId] ?? { status: "absent" },
    readAgentPoolStrict: (agentId) => agents[agentId] ?? { status: "absent" },
    isPoolFenceSeen: () => overrides?.fenceSeen ?? true,
    ...(overrides?.onPoolIgnored ? { onPoolIgnored: overrides.onPoolIgnored } : {}),
  };
}

describe("session-pool-rule: shared 5-step pool choice", () => {
  it("computes effectiveAllowedPoolsForProject without unioning defaultPoolId with Default Pool", () => {
    expect(effectiveAllowedPoolsForProject(undefined)).toEqual(["default"]);
    expect(effectiveAllowedPoolsForProject({})).toEqual(["default"]);
    expect(effectiveAllowedPoolsForProject({ allowedPools: [] })).toEqual(["default"]);
    expect(effectiveAllowedPoolsForProject({ defaultPoolId: "pool-p" })).toEqual(["pool-p"]);
    expect(effectiveAllowedPoolsForProject({ defaultPoolId: "pool-p", allowedPools: [] })).toEqual(["pool-p"]);
    expect(effectiveAllowedPoolsForProject({ defaultPoolId: "pool-p", allowedPools: ["pool-a", "pool-b"] })).toEqual([
      "pool-a",
      "pool-b",
    ]);
  });

  it("Rule 1: holds operator-picked session pool and server-verified operator-inherited child pool even outside project fence or on unreadable project", () => {
    const deps = makeDeps({
      projects: {
        "proj-fenced": { status: "present", defaultPoolId: "pool-p", allowedPools: ["pool-p"] },
        "proj-broken": { status: "unavailable", error: "db_locked" },
      },
    });

    expect(
      resolveSessionPoolChoice(
        { sessionPoolId: "pool-s", sessionPoolAssignedBy: "operator", projectId: "proj-fenced" },
        deps,
      ),
    ).toEqual({ kind: "selected", poolId: "pool-s", source: "session_explicit" });

    expect(
      resolveSessionPoolChoice(
        { sessionPoolId: "pool-s", sessionPoolAssignedBy: "operator", projectId: "proj-broken" },
        deps,
      ),
    ).toEqual({ kind: "selected", poolId: "pool-s", source: "session_explicit" });

    expect(
      resolveSessionPoolChoice(
        {
          sessionPoolId: "pool-s",
          sessionPoolAssignedBy: "inherited",
          sessionPoolInheritedFromOperator: true,
          projectId: "proj-fenced",
        },
        deps,
      ),
    ).toEqual({ kind: "selected", poolId: "pool-s", source: "session_inherited" });
  });

  it("Rule 2: checks non-operator session and parent pools against allowedPools in configured projects, and keeps them in unconfigured projects unless fenced", () => {
    const ignored: SessionPoolIgnoredEvent[] = [];
    const deps = makeDeps({
      projects: {
        "proj-multi": { status: "present", defaultPoolId: "pool-p", allowedPools: ["pool-p", "pool-s"] },
        "proj-default-only": { status: "present", defaultPoolId: "pool-p" },
        "proj-plain": { status: "present" },
      },
      onPoolIgnored: (event) => ignored.push(event),
    });

    // Allowed inherited pool holds.
    expect(
      resolveSessionPoolChoice(
        { sessionPoolId: "pool-s", sessionPoolAssignedBy: "inherited", projectId: "proj-multi" },
        deps,
      ),
    ).toEqual({ kind: "selected", poolId: "pool-s", source: "session_inherited" });

    // Outside inherited, agent-assigned, unattributed, and parent pools are ignored and logged in configured projects.
    expect(
      resolveSessionPoolChoice(
        { sessionPoolId: "pool-other", sessionPoolAssignedBy: "inherited", projectId: "proj-multi" },
        deps,
      ),
    ).toEqual({ kind: "selected", poolId: "pool-p", source: "project" });
    expect(
      resolveSessionPoolChoice(
        { sessionPoolId: "pool-other", sessionPoolAssignedBy: "agent", projectId: "proj-multi" },
        deps,
      ),
    ).toEqual({ kind: "selected", poolId: "pool-p", source: "project" });
    expect(resolveSessionPoolChoice({ sessionPoolId: "pool-other", projectId: "proj-multi" }, deps)).toEqual({
      kind: "selected",
      poolId: "pool-p",
      source: "project",
    });
    expect(resolveSessionPoolChoice({ parentPoolId: "pool-other", projectId: "proj-multi" }, deps)).toEqual({
      kind: "selected",
      poolId: "pool-p",
      source: "project",
    });

    // Project with defaultPoolId and no allowedPools admits only defaultPoolId (rejects "default").
    expect(
      resolveSessionPoolChoice(
        { sessionPoolId: "default", sessionPoolAssignedBy: "inherited", projectId: "proj-default-only" },
        deps,
      ),
    ).toEqual({ kind: "selected", poolId: "pool-p", source: "project" });

    // Project with no pool settings at all accepts all four ordinary-chat Rule 2 rows (inherited, agent, unattributed, parentPoolId).
    expect(
      resolveSessionPoolChoice(
        { sessionPoolId: "pool-x", sessionPoolAssignedBy: "inherited", projectId: "proj-plain" },
        deps,
      ),
    ).toEqual({ kind: "selected", poolId: "pool-x", source: "session_inherited" });
    expect(
      resolveSessionPoolChoice(
        { sessionPoolId: "pool-x", sessionPoolAssignedBy: "agent", projectId: "proj-plain" },
        deps,
      ),
    ).toEqual({ kind: "selected", poolId: "pool-x", source: "session_explicit" });
    expect(resolveSessionPoolChoice({ sessionPoolId: "pool-x", projectId: "proj-plain" }, deps)).toEqual({
      kind: "selected",
      poolId: "pool-x",
      source: "session_explicit",
    });
    expect(resolveSessionPoolChoice({ parentPoolId: "pool-x", projectId: "proj-plain" }, deps)).toEqual({
      kind: "selected",
      poolId: "pool-x",
      source: "session_inherited",
    });

    // Harness sessions pass fenceUnconfiguredProjectSessionPool so unconfigured projects still ignore non-default Rule 2 rows.
    expect(
      resolveSessionPoolChoice(
        {
          sessionPoolId: "pool-x",
          sessionPoolAssignedBy: "inherited",
          projectId: "proj-plain",
          fenceUnconfiguredProjectSessionPool: true,
        },
        deps,
      ),
    ).toEqual({ kind: "fallback" });
    expect(
      resolveSessionPoolChoice(
        {
          sessionPoolId: "pool-x",
          sessionPoolAssignedBy: "agent",
          projectId: "proj-plain",
          fenceUnconfiguredProjectSessionPool: true,
        },
        deps,
      ),
    ).toEqual({ kind: "fallback" });
    expect(
      resolveSessionPoolChoice(
        { sessionPoolId: "pool-x", projectId: "proj-plain", fenceUnconfiguredProjectSessionPool: true },
        deps,
      ),
    ).toEqual({ kind: "fallback" });

    expect(ignored.map((e) => `${e.tier}:${e.poolId}`)).toEqual([
      "session:pool-other",
      "session:pool-other",
      "session:pool-other",
      "parent:pool-other",
      "session:default",
      "session:pool-x",
      "session:pool-x",
      "session:pool-x",
    ]);
  });

  it("Rule 3 & Rule 4: uses agent pool when inside allowedPools or in a project with no settings; falls to project default or first listed allowed pool", () => {
    const ignored = vi.fn();
    const deps = makeDeps({
      projects: {
        "proj-multi": { status: "present", defaultPoolId: "pool-p", allowedPools: ["pool-p", "pool-a"] },
        "proj-fenced": { status: "present", defaultPoolId: "pool-p", allowedPools: ["pool-p"] },
        "proj-list-only": { status: "present", allowedPools: ["pool-first", "pool-second"] },
        "proj-plain": { status: "present" },
      },
      agents: {
        "agent-a": { status: "present", poolId: "pool-a" },
        "agent-second": { status: "present", poolId: "pool-second" },
      },
      onPoolIgnored: ignored,
    });

    // Agent inside allowedPools beats project default.
    expect(resolveSessionPoolChoice({ agentId: "agent-a", projectId: "proj-multi" }, deps)).toEqual({
      kind: "selected",
      poolId: "pool-a",
      source: "agent",
    });

    // Agent outside allowedPools is ignored and falls to project default.
    expect(resolveSessionPoolChoice({ agentId: "agent-a", projectId: "proj-fenced" }, deps)).toEqual({
      kind: "selected",
      poolId: "pool-p",
      source: "project",
    });

    // Agent in project with no pool settings at all applies.
    expect(resolveSessionPoolChoice({ agentId: "agent-a", projectId: "proj-plain" }, deps)).toEqual({
      kind: "selected",
      poolId: "pool-a",
      source: "agent",
    });

    // Project with allowedPools and no defaultPoolId:
    // - allowed agent pool still wins at Rule 3
    expect(resolveSessionPoolChoice({ agentId: "agent-second", projectId: "proj-list-only" }, deps)).toEqual({
      kind: "selected",
      poolId: "pool-second",
      source: "agent",
    });
    // - disallowed agent pool is ignored -> first entry in allowedPools at Rule 4
    expect(resolveSessionPoolChoice({ agentId: "agent-a", projectId: "proj-list-only" }, deps)).toEqual({
      kind: "selected",
      poolId: "pool-first",
      source: "project",
    });
    // - unassigned agent -> first entry in allowedPools at Rule 4
    expect(resolveSessionPoolChoice({ agentId: "agent-none", projectId: "proj-list-only" }, deps)).toEqual({
      kind: "selected",
      poolId: "pool-first",
      source: "project",
    });

    // Project with no pool settings and unassigned agent -> Rule 5 fallback.
    expect(resolveSessionPoolChoice({ agentId: "agent-none", projectId: "proj-plain" }, deps)).toEqual({
      kind: "fallback",
    });

    expect(ignored).toHaveBeenCalledTimes(2);
  });

  it("fails closed on unreadable project setting and on unreadable agent binding when fence is seen, while degrading unfenced agent reads", () => {
    const projectBroken = makeDeps({
      projects: { "proj-broken": { status: "unavailable", error: "db_locked" } },
      agents: { "agent-a": { status: "present", poolId: "pool-a" } },
    });
    expect(resolveSessionPoolChoice({ agentId: "agent-a", projectId: "proj-broken" }, projectBroken)).toEqual({
      kind: "unreadable",
      source: "project",
      error: "db_locked",
    });

    const agentBrokenFenced = makeDeps({
      projects: { "proj-p": { status: "present", defaultPoolId: "pool-p", allowedPools: ["pool-p"] } },
      agents: { "agent-a": { status: "unavailable", error: "routing_down" } },
      fenceSeen: true,
    });
    expect(resolveSessionPoolChoice({ agentId: "agent-a", projectId: "proj-p" }, agentBrokenFenced)).toEqual({
      kind: "unreadable",
      source: "agent",
      error: "routing_down",
    });

    const agentBrokenUnfenced = makeDeps({
      projects: { "proj-p": { status: "present", defaultPoolId: "pool-p", allowedPools: ["pool-p"] } },
      agents: { "agent-a": { status: "unavailable", error: "routing_down" } },
      fenceSeen: false,
    });
    expect(resolveSessionPoolChoice({ agentId: "agent-a", projectId: "proj-p" }, agentBrokenUnfenced)).toEqual({
      kind: "selected",
      poolId: "pool-p",
      source: "project",
    });
  });
});
