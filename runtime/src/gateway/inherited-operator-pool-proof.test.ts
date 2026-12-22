import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ActivePoolResolutionDeps,
  resolveActivePoolForContext,
  resolveInheritedPoolIdForChild,
} from "../agents/routing/active-pool.js";
import { type AccountPool, DEFAULT_ACCOUNT_POOL_ID } from "../agents/routing/pools-store.js";
import {
  resolveSessionPoolChoice,
  rowPoolInheritedFromOperator,
  type SessionRowPoolFields,
  sessionRowPoolInput,
  sessionRowRoutingPoolInput,
  setInheritedOperatorPoolProver,
} from "../agents/routing/session-pool-rule.js";
import { resolveSessionPoolIdForSideRun } from "../agents/routing/session-side-run-pool.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { cronRoutingContext } from "../cron/isolated-agent/model-selection.js";
import type { ProjectPoolPolicyReadResult } from "../projects/pool-read.js";
import {
  createInheritedOperatorPoolProver,
  INHERITED_POOL_PROOF_TTL_MS,
  proveInheritedOperatorPool,
  type UnprovenPoolReportDeps,
} from "./inherited-operator-pool-proof.js";

/*
 * Row shapes, as the releases wrote them (not today's types):
 *
 * - v4.0.74 `agents/subagent-spawn.ts:916-950`: the child's first `sessions.patch`
 *   carries `spawnedBy` and, when the parent had a pool, `poolId` +
 *   `poolAssignedBy: "inherited"` with `initiatedBy: "agent"`.
 * - v4.0.74 `agents/acp-spawn.ts:463-464`: the same pair on the harness child's
 *   creating patch, with `spawnedBy` set to the requester.
 * - v4.0.74 `agents/team-chat/runtime-thread.ts:843-935`: `sessions.create` with
 *   `parentSessionKey`, then a patch with `spawnedBy` and the inherited pool.
 * - v4.0.74 `gateway/sessions-patch.ts:1183-1188`: writes `poolId` and
 *   `poolAssignedBy`, and for an agent-initiated patch deletes
 *   `poolCoversChildren`. No `poolInheritedFromOperator` existed then.
 * - A row that has since run on 4.0.75 gains its transcript and token counts
 *   (`sessionFile`, `totalTokens`, ...) but still no mark: 4.0.75 stamps the mark
 *   only when a child row is created (`sessions-patch.ts:1159-1213` at b1983a2c52).
 */
const PARENT = "agent:main:aa:operator-chat";
const CHILD = "agent:main:subagent:old-child";
const GRANDCHILD = "agent:main:subagent:old-grandchild";
const HARNESS_CHILD = "agent:codex:acp:old-harness-child";
const TEAM_CHILD = "agent:researcher:subagent:a2a-old-teammate";

function operatorParent(poolId = "client-b", extra: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: "s-parent", updatedAt: 1, poolId, poolAssignedBy: "operator", ...extra } as SessionEntry;
}

/** v4.0.74 subagent child: `spawnedBy` + inherited pool, no cover flag, no mark. */
function subagentChild074(parentKey: string, poolId = "client-b"): SessionEntry {
  return {
    sessionId: "s-child",
    updatedAt: 2,
    spawnedBy: parentKey,
    spawnDepth: 1,
    poolId,
    poolAssignedBy: "inherited",
  } as SessionEntry;
}

/** v4.0.74 harness child, as acp-spawn's creating patch wrote it. */
function harnessChild074(parentKey: string, poolId = "client-b"): SessionEntry {
  return {
    sessionId: "s-harness",
    updatedAt: 2,
    spawnedBy: parentKey,
    poolId,
    poolAssignedBy: "inherited",
  } as SessionEntry;
}

/** v4.0.74 teammate: created with `parentSessionKey`, then patched with `spawnedBy` and the pool. */
function teammate074(parentKey: string, poolId = "client-b"): SessionEntry {
  return {
    sessionId: "s-team",
    updatedAt: 2,
    parentSessionKey: parentKey,
    spawnedBy: parentKey,
    label: "team-chat-main-1234abcd",
    poolId,
    poolAssignedBy: "inherited",
  } as SessionEntry;
}

/** The same subagent child after it has run on 4.0.75: transcript and tokens, still no mark. */
function subagentChildRanOn075(parentKey: string): SessionEntry {
  return {
    ...subagentChild074(parentKey),
    sessionFile: "/state/agents/main/sessions/s-child.jsonl",
    totalTokens: 1200,
    inputTokens: 900,
    outputTokens: 300,
    modelOverride: "claude-sonnet-4-5",
  } as SessionEntry;
}

function rowsReader(rows: Record<string, SessionEntry | Error>) {
  return vi.fn((key: string) => {
    const row = rows[key];
    if (row instanceof Error) {
      throw row;
    }
    return row;
  });
}

const POOLS: Record<string, AccountPool> = {
  default: {
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["a:d"],
    strategy: { kind: "inherit" },
  },
  "client-b": {
    id: "client-b",
    name: "Client B",
    isDefault: false,
    accountOrder: ["a:b"],
    strategy: { kind: "inherit" },
  },
  studio: { id: "studio", name: "Studio", isDefault: false, accountOrder: ["a:s"], strategy: { kind: "inherit" } },
};

/** Project "proj-studio" allows only `studio`: it now excludes the inherited `client-b`. */
const POLICIES: Record<string, ProjectPoolPolicyReadResult> = {
  "proj-studio": { status: "present", defaultPoolId: "studio", allowedPools: ["studio"] },
  "proj-bare": { status: "absent" },
};

const POOL_DEPS: ActivePoolResolutionDeps = {
  readPool: (id) => POOLS[id],
  readDefaultPool: () => POOLS.default,
  readAgentPoolStrict: () => ({ status: "absent" }),
  readProjectPoolPolicyStrict: (id) => POLICIES[id] ?? { status: "absent" },
  isPoolFenceSeen: () => true,
};

function reportDeps(overrides: Partial<UnprovenPoolReportDeps> = {}) {
  const claimed = new Set<string>();
  const deps: UnprovenPoolReportDeps & { notify: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } = {
    readSessionProjectId: () => "proj-studio",
    readProjectPolicy: (id) => POLICIES[id] ?? { status: "absent" },
    claimOnce: (key) => {
      if (claimed.has(key)) {
        return false;
      }
      claimed.add(key);
      return true;
    },
    warn: vi.fn(),
    notify: vi.fn(),
    poolName: (id) => POOLS[id]?.name ?? id,
    projectName: (id) => (id === "proj-studio" ? "Studio Work" : id),
    ...overrides,
  } as UnprovenPoolReportDeps & { notify: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
  return deps;
}

function register(rows: Record<string, SessionEntry | Error>, report = reportDeps(), now?: () => number) {
  const readRow = rowsReader(rows);
  setInheritedOperatorPoolProver(createInheritedOperatorPoolProver({ readRow, ...(now ? { now } : {}) }, report));
  return { readRow, report };
}

afterEach(() => {
  setInheritedOperatorPoolProver(undefined);
});

function resolveForRow(row: SessionRowPoolFields, projectId = "proj-studio", turn?: { sessionKey: string }) {
  return resolveActivePoolForContext({ ...sessionRowPoolInput(row, turn), agentId: "main", projectId }, POOL_DEPS);
}

describe("proveInheritedOperatorPool (live rows only)", () => {
  it("proves a v4.0.74 child, teammate and harness child of an operator-picked parent", () => {
    const readRow = rowsReader({ [PARENT]: operatorParent() });
    for (const row of [
      subagentChild074(PARENT),
      teammate074(PARENT),
      harnessChild074(PARENT),
      subagentChildRanOn075(PARENT),
    ]) {
      expect(proveInheritedOperatorPool(row, { readRow })).toEqual({ kind: "proven" });
    }
  });

  it("proves a grandchild through an unmarked child", () => {
    const readRow = rowsReader({ [PARENT]: operatorParent(), [CHILD]: subagentChild074(PARENT) });
    expect(proveInheritedOperatorPool(subagentChild074(CHILD), { readRow })).toEqual({ kind: "proven" });
  });

  it("proves from a parent that carries the mark itself", () => {
    const marked = { ...subagentChild074("agent:main:gone"), poolInheritedFromOperator: true } as SessionEntry;
    const readRow = rowsReader({ [CHILD]: marked });
    expect(proveInheritedOperatorPool(subagentChild074(CHILD), { readRow })).toEqual({ kind: "proven" });
  });

  it("treats a parent whose pool doesn't cover children as no operator choice", () => {
    const readRow = rowsReader({ [PARENT]: operatorParent("client-b", { poolCoversChildren: false }) });
    expect(proveInheritedOperatorPool(subagentChild074(PARENT), { readRow })).toEqual({ kind: "not_operator" });
  });

  it("treats a parent whose pool an agent picked as no operator choice", () => {
    const readRow = rowsReader({ [PARENT]: { ...operatorParent(), poolAssignedBy: "agent" } as SessionEntry });
    expect(proveInheritedOperatorPool(subagentChild074(PARENT), { readRow })).toEqual({ kind: "not_operator" });
  });

  it("leaves a child unproven when its parent is gone or now uses another pool", () => {
    expect(proveInheritedOperatorPool(subagentChild074(PARENT), { readRow: rowsReader({}) })).toEqual({
      kind: "unproven",
      cause: "parent_gone",
      parentKey: PARENT,
    });
    expect(
      proveInheritedOperatorPool(subagentChild074(PARENT), {
        readRow: rowsReader({ [PARENT]: operatorParent("studio") }),
      }),
    ).toEqual({ kind: "unproven", cause: "parent_pool_changed", parentKey: PARENT });
  });

  it("reports an unreadable chain, never a guess", () => {
    const readRow = rowsReader({ [PARENT]: new Error("sessions.db locked") });
    expect(proveInheritedOperatorPool(subagentChild074(PARENT), { readRow })).toEqual({ kind: "unreadable" });
  });

  it("reads nothing for a row that already carries the mark", () => {
    const readRow = rowsReader({});
    const repaired = { ...subagentChild074(PARENT), poolInheritedFromOperator: true } as SessionEntry;
    expect(proveInheritedOperatorPool(repaired, { readRow })).toEqual({ kind: "proven" });
    expect(readRow).not.toHaveBeenCalled();
  });
});

describe("an older child chat after the update, through the shared rule", () => {
  it("keeps the operator's pool when the project now excludes it, with proof", () => {
    register({ [PARENT]: operatorParent() });
    const resolved = resolveForRow(subagentChild074(PARENT));
    expect(resolved).toMatchObject({ poolId: "client-b", source: "session_inherited" });
  });

  it("keeps a grandchild on it too", () => {
    register({ [PARENT]: operatorParent(), [CHILD]: subagentChild074(PARENT) });
    expect(resolveForRow(subagentChild074(CHILD)).poolId).toBe("client-b");
  });

  it("follows the project's rule when the parent's pool doesn't cover children or an agent picked it", () => {
    register({ [PARENT]: operatorParent("client-b", { poolCoversChildren: false }) });
    expect(resolveForRow(subagentChild074(PARENT)).poolId).toBe("studio");
    register({ [PARENT]: { ...operatorParent(), poolAssignedBy: "agent" } as SessionEntry });
    expect(resolveForRow(subagentChild074(PARENT)).poolId).toBe("studio");
  });

  it("stops the turn, rather than moving it, when the parent can't be read", () => {
    register({ [PARENT]: new Error("sessions.db locked") });
    const resolved = resolveForRow(subagentChild074(PARENT));
    // The unreadable-project stop: an empty, fenced Default, never another payer's accounts.
    expect(resolved).toMatchObject({ poolId: DEFAULT_ACCOUNT_POOL_ID, storeUnavailableFenced: true });
    expect(resolved.pool?.accountOrder).toEqual([]);
  });

  it("is not stopped by an unreadable parent when the project allows the pool anyway", () => {
    register({ [PARENT]: new Error("sessions.db locked") });
    expect(resolveForRow(subagentChild074(PARENT, "studio")).poolId).toBe("studio");
  });

  it("keeps a coding-harness child on the operator's pool, also in a project with no pool settings", () => {
    register({ [PARENT]: operatorParent() });
    for (const projectId of ["proj-studio", "proj-bare"]) {
      const choice = resolveSessionPoolChoice(
        { ...sessionRowPoolInput(harnessChild074(PARENT)), projectId, fenceUnconfiguredProjectSessionPool: true },
        {
          readProjectPoolPolicyStrict: (id) => POLICIES[id] ?? { status: "absent" },
          readAgentPoolStrict: () => ({ status: "absent" }),
          isPoolFenceSeen: () => true,
        },
      );
      expect(choice, projectId).toEqual({ kind: "selected", poolId: "client-b", source: "session_inherited" });
    }
  });

  it("lets an older child pass the operator's pool on to a child it starts now", () => {
    register({ [PARENT]: operatorParent() });
    const oldChild = subagentChild074(PARENT);
    expect(
      resolveInheritedPoolIdForChild(
        {
          parentSessionPoolId: oldChild.poolId,
          parentSessionPoolAssignedBy: oldChild.poolAssignedBy,
          parentSessionPoolInheritedFromOperator: rowPoolInheritedFromOperator(oldChild) ? true : undefined,
          parentProjectId: "proj-studio",
        },
        POOL_DEPS,
      ),
    ).toBe("client-b");
  });

  it("keeps a side run (a cut-down row) on the operator's pool", () => {
    register({ [PARENT]: operatorParent() });
    const row = subagentChild074(PARENT);
    expect(
      resolveSessionPoolIdForSideRun(
        { sessionKey: CHILD, agentId: "main" },
        {
          readSessionPool: () => ({
            poolId: row.poolId,
            poolAssignedBy: row.poolAssignedBy,
            sessionId: row.sessionId,
            spawnedBy: row.spawnedBy,
          }),
          readSessionProjectId: () => "proj-studio",
          poolDeps: POOL_DEPS,
        },
      ),
    ).toBe("client-b");
  });

  it("carries the proof into a scheduled run's routing context straight after the update", () => {
    const { report } = register({ [PARENT]: operatorParent() });
    const context = cronRoutingContext({
      agentId: "main",
      sessionKey: CHILD,
      fromScheduler: true,
      ...sessionRowRoutingPoolInput(subagentChildRanOn075(PARENT), { sessionKey: CHILD }),
      projectId: "proj-studio",
    });
    expect(context).toMatchObject({ poolId: "client-b", sessionPoolInheritedFromOperator: true });
    expect(report.notify).not.toHaveBeenCalled();
  });

  it("re-reads the parent once the proof is stale, so a later change counts", () => {
    let clock = 1_000;
    const rows: Record<string, SessionEntry | Error> = { [PARENT]: operatorParent() };
    const { readRow } = register(rows, reportDeps(), () => clock);
    const child = subagentChild074(PARENT);
    expect(rowPoolInheritedFromOperator(child)).toBe(true);
    rows[PARENT] = operatorParent("studio");
    expect(rowPoolInheritedFromOperator(child)).toBe(true);
    expect(readRow).toHaveBeenCalledTimes(1);
    clock += INHERITED_POOL_PROOF_TTL_MS;
    expect(rowPoolInheritedFromOperator(child)).toBe(false);
  });
});

describe("telling the operator", () => {
  it("tells him once, on a turn, when an unproven pool is set aside", () => {
    const report = reportDeps();
    register({}, report);
    const child = subagentChild074(PARENT);

    expect(resolveForRow(child, "proj-studio", { sessionKey: CHILD }).poolId).toBe("studio");
    resolveForRow(child, "proj-studio", { sessionKey: CHILD });

    expect(report.notify).toHaveBeenCalledTimes(1);
    expect(report.notify.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: CHILD,
      dedupeKey: `pool-set-aside:${CHILD}:client-b`,
    });
    expect(report.notify.mock.calls[0]?.[0].message).toContain("no longer exists");
    expect(report.warn).toHaveBeenCalledTimes(1);
  });

  it("says nothing when the pool is only read, not paid from", () => {
    const report = reportDeps();
    register({}, report);
    resolveForRow(subagentChild074(PARENT));
    expect(report.notify).not.toHaveBeenCalled();
  });

  it("names a parent that now uses another pool", () => {
    const report = reportDeps();
    register({ [PARENT]: operatorParent("studio") }, report);
    resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD });
    expect(report.notify.mock.calls[0]?.[0].message).toContain("now uses another pool");
  });

  it("says nothing for a parent whose pool an agent picked, or when the project allows the pool", () => {
    const report = reportDeps();
    register({ [PARENT]: { ...operatorParent(), poolAssignedBy: "agent" } as SessionEntry }, report);
    resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD });
    register({}, report);
    resolveForRow(subagentChild074(PARENT, "studio"), "proj-studio", { sessionKey: CHILD });
    expect(report.notify).not.toHaveBeenCalled();
  });

  it("says nothing for an unreadable parent", () => {
    const report = reportDeps();
    register({ [PARENT]: new Error("sessions.db locked") }, report);
    resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD });
    expect(report.notify).not.toHaveBeenCalled();
  });

  it("in a project with no pool settings, tells only about a coding-harness chat", () => {
    const report = reportDeps({ readSessionProjectId: () => "proj-bare" });
    register({}, report);
    sessionRowPoolInput(subagentChild074(PARENT), { sessionKey: CHILD });
    expect(report.notify).not.toHaveBeenCalled();
    sessionRowPoolInput(harnessChild074(PARENT), { sessionKey: HARNESS_CHILD });
    expect(report.notify).toHaveBeenCalledTimes(1);
    expect(report.notify.mock.calls[0]?.[0].sessionKey).toBe(HARNESS_CHILD);
  });

  it("doesn't tell him again after the notice was claimed, even in a new process", () => {
    const claimed = new Set<string>([`pool-set-aside:${TEAM_CHILD}:client-b`]);
    const report = reportDeps({ claimOnce: (key) => !claimed.has(key) && Boolean(claimed.add(key)) });
    register({}, report);
    sessionRowPoolInput(teammate074(PARENT), { sessionKey: TEAM_CHILD });
    expect(report.notify).not.toHaveBeenCalled();
  });

  it("never lets a failing notice change the payer", () => {
    const report = reportDeps({
      claimOnce: () => {
        throw new Error("1p.db locked");
      },
    });
    register({}, report);
    expect(resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD }).poolId).toBe("studio");
  });

  it("reads rows as stored when no prover is registered", () => {
    setInheritedOperatorPoolProver(undefined);
    expect(sessionRowPoolInput(subagentChild074(GRANDCHILD))).toEqual({
      sessionPoolId: "client-b",
      sessionPoolAssignedBy: "inherited",
    });
  });
});
