/** The pool 4.0.74 chose beside the one the shared rule chooses, for each kind of setting where they differ. */
import { describe, expect, it } from "vitest";
import type { ProjectPoolBinding } from "../../projects/pool-read.js";
import {
  helperChange,
  otherProjectHelperChange,
  poolChange,
  type PoolChat,
  type PoolSettings,
} from "./pool-changes.js";

const WEB = "website";

function settings(
  project: Partial<ProjectPoolBinding>,
  agentPools: Record<string, string> = {},
  over: Partial<PoolSettings> = {},
): PoolSettings {
  return {
    projects: new Map([[WEB, { id: WEB, name: "Website", ...project }]]),
    agentPools: new Map(Object.entries(agentPools)),
    harnessFallback: (harness) => `fallback-${harness}`,
    agentsSetSince: new Set(),
    projectsEditedSince: new Set(),
    ...over,
  };
}

const chat = (over: Partial<PoolChat> = {}): PoolChat => ({ agentId: "nova", projectId: WEB, ...over });
const inherited = (poolId: string, over: Partial<PoolChat> = {}): PoolChat =>
  chat({ agentId: "rex", poolId, poolAssignedBy: "inherited", ...over });

describe("poolChange", () => {
  it("an agent's pool outside the project's pools gives way to the project's", () => {
    expect(poolChange(chat(), settings({ allowedPools: ["client-a"] }, { nova: "personal" }))).toMatchObject({
      before: "personal",
      now: "client-a",
      certain: true,
      harness: false,
      heldByChat: false,
    });
  });

  it("a harness chat follows its agent's allowed pool before the project's default", () => {
    const project = { defaultPoolId: "client-a", allowedPools: ["client-a", "personal"] };
    expect(poolChange(chat({ harness: "codex" }), settings(project, { nova: "personal" }))).toMatchObject({
      before: "client-a",
      now: "personal",
      harness: true,
    });
    // An ordinary chat followed its agent already.
    expect(poolChange(chat(), settings(project, { nova: "personal" }))).toBeUndefined();
  });

  it("a harness chat that carries Default Pool follows a project default with no list", () => {
    const carried = inherited("default", { harness: "codex" });
    expect(poolChange(carried, settings({ defaultPoolId: "client-a" }))).toMatchObject({
      before: "default",
      now: "client-a",
      heldByChat: true,
      certain: true,
    });
  });

  it("a list with no default pays from its first pool, and an agent without a pool leaves the past uncertain", () => {
    const list = settings({ allowedPools: ["client-a", "client-b"] });
    expect(poolChange(chat(), list)).toMatchObject({ before: "default", now: "client-a", certain: false });
    expect(poolChange(chat({ harness: "codex" }), list)).toMatchObject({ before: "fallback-codex", now: "client-a" });
  });

  it("a project edited since the update leaves the past uncertain", () => {
    const edited = { projectsEditedSince: new Set([WEB]) };
    expect(poolChange(chat(), settings({ allowedPools: ["client-a"] }, { nova: "personal" }, edited))?.certain).toBe(
      false,
    );
  });

  it("says nothing where the payer is the same, chosen by the operator, told in the chat, or set since", () => {
    const list = { allowedPools: ["client-a"] };
    expect(poolChange(chat(), settings({ defaultPoolId: "client-a" }))).toBeUndefined();
    expect(poolChange(chat(), settings({}, { nova: "personal" }))).toBeUndefined();
    const picked = chat({ harness: "codex", poolId: "personal", poolAssignedBy: "operator" });
    expect(poolChange(picked, settings(list))).toBeUndefined();
    expect(poolChange(inherited("personal"), settings(list))).toBeUndefined();
    const setSince = { agentsSetSince: new Set(["nova"]) };
    expect(poolChange(chat(), settings(list, { nova: "personal" }, setSince))).toBeUndefined();
  });
});

describe("helperChange", () => {
  it("a new helper no longer takes its starter's agent pool in a project with no pool settings", () => {
    expect(helperChange(inherited("personal"), "nova", settings({}, { nova: "personal" }))).toEqual({
      agentId: "nova",
      projectId: WEB,
      before: "personal",
      now: "default",
      helperId: undefined,
    });
  });

  it("names the helper's agent when its own pool pays", () => {
    const pools = { nova: "personal", rex: "rex-pool" };
    expect(helperChange(inherited("personal"), "nova", settings({}, pools))).toMatchObject({
      now: "rex-pool",
      helperId: "rex",
    });
  });

  it("pays from the project's pool where the project doesn't allow the starter's", () => {
    const project = settings({ defaultPoolId: "client-a" }, { nova: "personal" });
    expect(helperChange(inherited("personal"), "nova", project)).toMatchObject({ before: "personal", now: "client-a" });
  });

  it("says nothing where the pool is still passed on, or nothing shows it was", () => {
    const pools = { nova: "personal" };
    const allowed = settings({ allowedPools: ["personal"] }, pools);
    expect(helperChange(inherited("personal"), "nova", allowed)).toBeUndefined();
    const open = settings({}, pools);
    expect(helperChange(inherited("client-a"), "nova", open)).toBeUndefined();
    expect(helperChange(inherited("personal", { poolAssignedBy: "operator" }), "nova", open)).toBeUndefined();
    expect(helperChange(inherited("personal", { agentId: "nova" }), "nova", open)).toBeUndefined();
    expect(helperChange(inherited("personal", { harness: "codex" }), "nova", open)).toBeUndefined();
    const setSince = settings({}, pools, { agentsSetSince: new Set(["nova"]) });
    expect(helperChange(inherited("personal"), "nova", setSince)).toBeUndefined();
  });
});

describe("a helper started from another project", () => {
  const helper = inherited("client-b", { poolInheritedFromOperator: true });
  const starter = { agentId: "nova", projectId: "studio", poolId: "client-b", picked: true };

  it("pays by its own project's rule, not from the pool picked for its starter", () => {
    expect(otherProjectHelperChange(helper, starter, settings({ defaultPoolId: "client-a" }))).toMatchObject({
      before: "client-b",
      now: "client-a",
      passedOnBy: "choice",
      ownPool: false,
      projectDefault: "client-a",
      projectHasList: false,
      projectAllowsBefore: false,
    });
    expect(otherProjectHelperChange(helper, starter, settings({}, { rex: "rex-pool" }))).toMatchObject({
      now: "rex-pool",
      ownPool: true,
    });
    const harness = { ...helper, harness: "codex" };
    expect(otherProjectHelperChange(harness, starter, settings({}))).toMatchObject({ now: "fallback-codex" });
  });

  it("leaves out a coding-harness helper that ignored the pool on its row", () => {
    const unmarked = inherited("client-b", { harness: "codex" });
    expect(otherProjectHelperChange(unmarked, starter, settings({ allowedPools: ["client-a"] }))).toBeUndefined();
    const marked = { ...unmarked, poolInheritedFromOperator: true as const };
    expect(otherProjectHelperChange(marked, starter, settings({ allowedPools: ["client-a"] }))).toMatchObject({
      before: "client-b",
      now: "client-a",
    });
  });

  it("falls back to the pool of its agent's own harness, or Default Pool for an ordinary agent", () => {
    const onCodex = { ...helper, harness: "codex" };
    expect(otherProjectHelperChange({ ...onCodex, poolHarness: "arc" }, starter, settings({}))).toMatchObject({
      now: "default",
    });
    expect(otherProjectHelperChange({ ...onCodex, poolHarness: "claude" }, starter, settings({}))).toMatchObject({
      now: "fallback-claude",
    });
  });

  it("isn't passed its starter's carried pool or its starter's agent's pool, where its project allows them", () => {
    const list = { allowedPools: ["client-a", "personal"] };
    const carried = { ...starter, poolId: "personal", picked: false };
    expect(otherProjectHelperChange(inherited("personal"), carried, settings(list))).toMatchObject({
      before: "personal",
      now: "client-a",
      passedOnBy: "carried",
    });
    const byAgent = { ...starter, poolId: undefined, picked: false };
    for (const harness of [undefined, "codex"]) {
      const older = inherited("personal", { harness });
      expect(otherProjectHelperChange(older, byAgent, settings(list, { nova: "personal" }))).toMatchObject({
        before: "personal",
        now: "client-a",
        passedOnBy: "agent",
        starterId: "nova",
        harness: Boolean(harness),
      });
    }
    // Not allowed there: the pools' part tells it.
    const other = settings({ allowedPools: ["client-a"] }, { nova: "personal" });
    expect(otherProjectHelperChange(inherited("personal"), byAgent, other)).toBeUndefined();
  });

  it("pays from its agent's allowed pool where the project's pool was passed on", () => {
    const project = settings(
      { defaultPoolId: "client-a", allowedPools: ["client-a", "rex-pool"] },
      { rex: "rex-pool" },
    );
    const plain = { ...starter, poolId: undefined, picked: false };
    expect(otherProjectHelperChange(inherited("client-a"), plain, project)).toMatchObject({
      before: "client-a",
      now: "rex-pool",
      passedOnBy: "project",
      ownPool: true,
    });
  });

  it("is no change in the starter's own project, without that pool on its row, or where the same pool pays", () => {
    const open = settings({ defaultPoolId: "client-a" });
    expect(otherProjectHelperChange(helper, { ...starter, projectId: WEB }, open)).toBeUndefined();
    expect(otherProjectHelperChange(helper, { ...starter, poolId: undefined, picked: false }, open)).toBeUndefined();
    expect(otherProjectHelperChange(helper, starter, settings({ defaultPoolId: "client-b" }))).toBeUndefined();
  });
});
