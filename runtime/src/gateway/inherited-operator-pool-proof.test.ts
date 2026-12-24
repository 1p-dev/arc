import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ActivePoolResolutionDeps,
  resolveActivePoolForContext,
  resolveInheritedPoolIdForChild,
  UNREADABLE_ACTIVE_POOL_ID,
} from "../agents/routing/active-pool.js";
import { type AccountPool, DEFAULT_ACCOUNT_POOL_ID } from "../agents/routing/pools-store.js";
import {
  resolveSessionPoolChoice,
  rowPoolInheritedFromOperator,
  rowPoolKeptForOwnRuns,
  bindPayingSessionRowKey,
  notePayingTurnPool,
  type SessionRowPoolFields,
  sessionRowPoolInput,
  sessionRowPoolInputStored,
  sessionRowRoutingPoolInput,
  setInheritedOperatorPoolProver,
} from "../agents/routing/session-pool-rule.js";
import { resolveSessionPoolIdForSideRun } from "../agents/routing/session-side-run-pool.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { cronRoutingContext } from "../cron/isolated-agent/model-selection.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { projectIdForOperatorRequest } from "../projects/notification-projects.js";
import type { ProjectPoolPolicyReadResult } from "../projects/pool-read.js";
import {
  createInheritedOperatorPoolProver,
  INHERITED_POOL_PROOF_TTL_MS,
  proveInheritedOperatorPool,
  type ChatDatingDeps,
  isChatMadeBeforeMark,
  poolWithoutInherited,
  readRowStrict,
  reportUnprovenInheritedPool,
  type ReadRowStrictDeps,
  writePoolChatNotice,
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
  "proj-empty": { status: "present" },
};

const POOL_DEPS: ActivePoolResolutionDeps = {
  readPool: (id) => POOLS[id],
  readDefaultPool: () => POOLS.default,
  readAgentPoolStrict: () => ({ status: "absent" }),
  readProjectPoolPolicyStrict: (id) => POLICIES[id] ?? { status: "absent" },
  isPoolFenceSeen: () => true,
};

type ReportDouble = UnprovenPoolReportDeps & {
  notify: ReturnType<typeof vi.fn>;
  notifyChat: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  claimed: Set<string>;
};

function reportDeps(overrides: Partial<UnprovenPoolReportDeps> = {}): ReportDouble {
  const claimed = new Set<string>();
  return {
    readSessionProjectId: () => "proj-studio",
    readProjectPolicy: (id) => POLICIES[id] ?? { status: "absent" },
    isClaimed: (key) => claimed.has(key),
    claim: (key) => {
      claimed.add(key);
    },
    newPoolOf: () => "studio",
    warn: vi.fn(),
    notifyChat: vi.fn(() => true),
    notify: vi.fn(async () => {}),
    poolName: (id) => POOLS[id]?.name ?? id,
    projectName: (id) => (id === "proj-studio" ? "Studio Work" : id),
    claimed,
    ...overrides,
  } as ReportDouble;
}

/** A mark writer over the test's rows, standing in for the session store's guarded update. */
function markDouble(rows: Record<string, SessionEntry | Error>) {
  const write = vi.fn(async (sessionKey: string, still: (live: SessionEntry) => boolean) => {
    const live = rows[sessionKey];
    if (!live || live instanceof Error || !still(live)) {
      return false;
    }
    rows[sessionKey] = { ...live, poolInheritedFromOperator: true };
    return true;
  });
  return { write };
}

type Notice = { message: string; sessionKey: string; dedupeKey: string };

function noticeAt(report: ReportDouble, index = 0): Notice {
  const call = report.notify.mock.calls[index];
  if (!call) {
    throw new Error(`no notice ${index}`);
  }
  return call[0] as Notice;
}

/** Let the background mark and notice settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** The upgrade from the 4.0.74 schema, and chat creation times either side of it. */
const MARK_SINCE = "2026-12-22T00:30:00.000Z";
const MADE_BEFORE = "2026-12-10T09:00:00.000Z";
const MADE_AFTER = "2026-12-22T01:00:00.000Z";

/** Dating as the gateway reads it: the install's upgrade time, and each chat's catalogue `createdAt`. */
function dating(createdAt: Record<string, string> = {}, since: string | null = MARK_SINCE): ChatDatingDeps {
  return {
    markSince: () => since ?? undefined,
    createdAtOf: (key) => createdAt[key],
    keyOfSessionId: () => undefined,
  };
}

/** Not dated: an install already past the schema (4.0.75 on Dev), or a chat made since. */
const UNDATED = dating({}, null);

function register(
  rows: Record<string, SessionEntry | Error>,
  report: ReportDouble = reportDeps(),
  now?: () => number,
  mark = markDouble(rows),
  dates: ChatDatingDeps = UNDATED,
) {
  const readRow = rowsReader(rows);
  setInheritedOperatorPoolProver(
    createInheritedOperatorPoolProver({ readRow, ...(now ? { now } : {}) }, report, mark, dates),
  );
  return { readRow, report, mark };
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

  it("stops the turn of a chat not dated as old, rather than moving it, when the parent can't be read", () => {
    register({ [PARENT]: new Error("sessions.db locked") });
    const resolved = resolveForRow(subagentChild074(PARENT));
    // No pool at all, not Default: nothing later can read a real pool by this id and pay from it.
    expect(resolved).toMatchObject({ poolId: UNREADABLE_ACTIVE_POOL_ID, exists: false });
    expect(resolved.poolId).not.toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(resolved.pool?.accountOrder).toEqual([]);
  });

  it("is not stopped by an unreadable parent when the project allows the pool anyway", () => {
    register({ [PARENT]: new Error("sessions.db locked") });
    expect(resolveForRow(subagentChild074(PARENT, "studio")).poolId).toBe("studio");
  });

  it("leaves a coding-harness child exactly as stored: no proof, no mark, no notice", async () => {
    const rows: Record<string, SessionEntry | Error> = {
      [PARENT]: operatorParent(),
      [HARNESS_CHILD]: harnessChild074(PARENT),
    };
    const { mark, report, readRow } = register(rows);
    const stored = sessionRowPoolInputStored(rows[HARNESS_CHILD] as SessionEntry);
    expect(stored.sessionPoolInheritedFromOperator).toBeUndefined();
    // Even on a shared turn path, a harness key reads its stored mark only.
    const onTurn = sessionRowPoolInput(rows[HARNESS_CHILD] as SessionEntry, { sessionKey: HARNESS_CHILD });
    expect(onTurn.sessionPoolInheritedFromOperator).toBeUndefined();
    for (const projectId of ["proj-studio", "proj-bare"]) {
      const choice = resolveSessionPoolChoice(
        { ...stored, projectId },
        {
          readProjectPoolPolicyStrict: (id) => POLICIES[id] ?? { status: "absent" },
          readAgentPoolStrict: () => ({ status: "absent" }),
          isPoolFenceSeen: () => true,
        },
      );
      // As on 4.0.74: the inherited pool is set aside, never moved onto.
      expect(choice, projectId).not.toMatchObject({ kind: "selected", poolId: "client-b" });
    }
    await settle();
    expect(readRow).not.toHaveBeenCalled();
    expect(mark.write).not.toHaveBeenCalled();
    expect(report.notify).not.toHaveBeenCalled();
    expect(report.notifyChat).not.toHaveBeenCalled();
  });

  it("keeps a stored mark on a coding-harness child as it is", () => {
    const marked = { ...harnessChild074(PARENT), poolInheritedFromOperator: true } as SessionEntry;
    expect(sessionRowPoolInputStored(marked).sessionPoolInheritedFromOperator).toBe(true);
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

describe("a chat made before the mark existed (C)", () => {
  const OLD = dating({ [CHILD]: MADE_BEFORE, [TEAM_CHILD]: MADE_BEFORE });

  it("keeps the pool it already pays from when nothing proves it, and says so once", async () => {
    const report = reportDeps();
    register({}, report, undefined, undefined, OLD);
    const child = { ...subagentChild074(PARENT), title: "Quarterly numbers" } as SessionEntry;

    expect(resolveForRow(child, "proj-studio", { sessionKey: CHILD }).poolId).toBe("client-b");
    await settle();
    expect(resolveForRow(child, "proj-studio", { sessionKey: CHILD }).poolId).toBe("client-b");
    await settle();

    expect(report.notify).toHaveBeenCalledTimes(1);
    expect(noticeAt(report).message).toContain('"Quarterly numbers" keeps paying from pool Client B');
    expect(noticeAt(report).message).toContain(
      "Nothing changed for this chat, but it doesn't pass Client B on to helpers it starts in project Studio Work from now on. " +
        "To move it, open the chat's account pool and choose one the project allows. " +
        "To keep it and pass it on to helpers in project Studio Work, choose Inherit there, then choose Client B and confirm.",
    );
    expect(report.notifyChat).toHaveBeenCalledTimes(1);
    expect(report.notifyChat.mock.calls[0]?.[0]).toMatchObject({
      text: expect.stringContaining(
        "It doesn't pass Client B on to helpers it starts in project Studio Work, " +
          "unless the operator chooses Client B for it or the project allows Client B. " +
          "The operator has been told and can change it.",
      ),
    });
  });

  it("keeps it for every paying path: web chat, a channel message, a follow-up and a scheduled run", async () => {
    const report = reportDeps();
    register({}, report, undefined, undefined, OLD);
    const row = subagentChildRanOn075(PARENT);
    // The reply paths (web chat, channel messages, heartbeats, follow-ups) read the row with the turn's key.
    expect(resolveForRow(row, "proj-studio", { sessionKey: CHILD }).poolId).toBe("client-b");
    expect(
      cronRoutingContext({
        agentId: "main",
        sessionKey: CHILD,
        fromScheduler: true,
        ...sessionRowRoutingPoolInput(row, { sessionKey: CHILD }),
        projectId: "proj-studio",
      }),
    ).toMatchObject({ poolId: "client-b", sessionPoolInheritedFromOperator: true });
    await settle();
    expect(report.notify).toHaveBeenCalledTimes(1);
  });

  it("keeps it when the parent's pool was an agent's pick, and says so", async () => {
    const report = reportDeps();
    register(
      { [PARENT]: { ...operatorParent(), poolAssignedBy: "agent" } as SessionEntry },
      report,
      undefined,
      undefined,
      OLD,
    );
    expect(resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD }).poolId).toBe("client-b");
    await settle();
    expect(noticeAt(report).message).toContain("chosen by an agent");
  });

  it("keeps it neutrally when the parent's own row never carried the pool (4.0.74 agent or project pool)", async () => {
    const report = reportDeps();
    const parentWithoutPool = { sessionId: "s-parent", updatedAt: 1 } as SessionEntry;
    register({ [PARENT]: parentWithoutPool }, report, undefined, undefined, OLD);
    expect(resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD }).poolId).toBe("client-b");
    await settle();
    expect(noticeAt(report).message).toContain("doesn't record that pool on itself");
    expect(noticeAt(report).message).not.toContain("now uses another pool");
  });

  it("keeps it for the turn when the parent can't be read, telling no one and caching nothing", async () => {
    const report = reportDeps();
    const rows: Record<string, SessionEntry | Error> = { [PARENT]: new Error("sessions.db locked") };
    const { readRow } = register(rows, report, undefined, undefined, OLD);
    const child = subagentChild074(PARENT);
    expect(resolveForRow(child, "proj-studio", { sessionKey: CHILD }).poolId).toBe("client-b");
    resolveForRow(child, "proj-studio", { sessionKey: CHILD });
    await settle();
    expect(readRow).toHaveBeenCalledTimes(2);
    expect(report.notify).not.toHaveBeenCalled();
    expect(report.notifyChat).not.toHaveBeenCalled();
  });

  it("writes the mark and tells no one when the parents prove the operator's pick", async () => {
    const rows: Record<string, SessionEntry | Error> = {
      [PARENT]: operatorParent(),
      [CHILD]: subagentChild074(PARENT),
    };
    const { mark, report } = register(rows, reportDeps(), undefined, undefined, OLD);
    sessionRowPoolInput(rows[CHILD] as SessionEntry, { sessionKey: CHILD });
    await settle();
    expect(mark.write).toHaveBeenCalledTimes(1);
    expect(report.notify).not.toHaveBeenCalled();
  });
});

describe("what an older chat's kept pool is good for", () => {
  const OLD: ChatDatingDeps = { ...dating({ [CHILD]: MADE_BEFORE }), keyOfSessionId: () => CHILD };

  it("covers the chat's own runs, never a child: no mark passed on, no card skipped", () => {
    register(
      { [PARENT]: { ...operatorParent(), poolAssignedBy: "agent" } as SessionEntry },
      reportDeps(),
      undefined,
      undefined,
      OLD,
    );
    const child = subagentChild074(PARENT);
    expect(rowPoolKeptForOwnRuns(child)).toBe(true);
    expect(sessionRowPoolInput(child).sessionPoolInheritedFromOperator).toBe(true);
    expect(rowPoolInheritedFromOperator(child)).toBe(false);
    // A child it starts now follows the project's pools, as on the base.
    expect(
      resolveInheritedPoolIdForChild(
        {
          parentSessionPoolId: child.poolId,
          parentSessionPoolAssignedBy: child.poolAssignedBy,
          parentSessionPoolInheritedFromOperator: rowPoolInheritedFromOperator(child) ? true : undefined,
          parentProjectId: "proj-studio",
        },
        POOL_DEPS,
      ),
    ).toBe("studio");
  });

  it("still counts a real proof as the operator's choice for a child", () => {
    register({ [PARENT]: operatorParent() }, reportDeps(), undefined, undefined, OLD);
    expect(rowPoolInheritedFromOperator(subagentChild074(PARENT))).toBe(true);
  });

  it("reads a harness row by its own meta, with no turn key: stored mark only", () => {
    const { readRow } = register({ [PARENT]: operatorParent() }, reportDeps(), undefined, undefined, OLD);
    const withAcp = { ...harnessChild074(PARENT), acp: { agent: "codex" } } as unknown as SessionEntry;
    const onHarnessTarget = {
      ...subagentChild074(PARENT),
      sessionTarget: { kind: "harness", harness: "claude-code" },
    } as unknown as SessionEntry;
    for (const row of [withAcp, onHarnessTarget]) {
      expect(sessionRowPoolInput(row).sessionPoolInheritedFromOperator).toBeUndefined();
      expect(rowPoolInheritedFromOperator(row)).toBe(false);
      expect(rowPoolKeptForOwnRuns(row)).toBe(false);
    }
    expect(readRow).not.toHaveBeenCalled();
  });
});

describe("the notice in the chat", () => {
  it("still raises the Inbox entry once when the chat's notice fails, and retries only the chat's", async () => {
    const report = reportDeps();
    report.notifyChat.mockReturnValueOnce(false);
    register({}, report);
    const child = subagentChild074(PARENT);

    resolveForRow(child, "proj-studio", { sessionKey: CHILD });
    await settle();
    expect(report.notify).toHaveBeenCalledTimes(1);
    expect([...report.claimed]).toEqual([`pool-moved:${CHILD}:client-b:inbox`]);

    resolveForRow(child, "proj-studio", { sessionKey: CHILD });
    await settle();
    expect(report.notifyChat).toHaveBeenCalledTimes(2);
    expect(report.notify).toHaveBeenCalledTimes(1);
    expect(report.claimed.size).toBe(2);
  });

  it("tells a chat again when it moves after it was told it keeps its pool", async () => {
    const report = reportDeps();
    const proof = { kind: "unproven" as const, cause: "parent_gone" as const, parentKey: PARENT };
    await reportUnprovenInheritedPool({ sessionKey: CHILD, poolId: "client-b", proof, kept: true }, report);
    await reportUnprovenInheritedPool({ sessionKey: CHILD, poolId: "client-b", proof, kept: false }, report);
    expect(report.notify).toHaveBeenCalledTimes(2);
    expect(noticeAt(report, 0).message).toContain("keeps paying");
    expect(noticeAt(report, 1).message).toContain("moved from pool");
  });
});

describe("where the notices land", () => {
  it("writes the chat's notice with the source and event the chat page draws", () => {
    const append = vi.fn(() => ({ ok: true }));
    expect(
      writePoolChatNotice(
        { sessionKey: CHILD, text: "This chat now pays from pool Studio.", idempotencyKey: "k", event: "moved" },
        append,
      ),
    ).toBe(true);
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: CHILD,
        type: "system-notice",
        idempotencyKey: "k",
        data: { source: "account-pools", event: "moved" },
      }),
    );
  });

  it("files an Inbox entry of Arc's own under the project it names", () => {
    expect(projectIdForOperatorRequest({ kind: "system", id: "account-pools", projectId: "proj-studio" })).toBe(
      "proj-studio",
    );
    expect(projectIdForOperatorRequest({ kind: "system", id: "account-pools" })).toBeUndefined();
  });
});

describe("dating a chat", () => {
  const deps = (createdAt: string | undefined, since: string | null = MARK_SINCE): ChatDatingDeps => ({
    markSince: () => since ?? undefined,
    createdAtOf: () => createdAt,
    keyOfSessionId: () => CHILD,
  });

  it("counts a chat made before the upgrade as old", () => {
    expect(isChatMadeBeforeMark(subagentChild074(PARENT), CHILD, deps(MADE_BEFORE))).toBe(true);
  });

  it("finds the chat's key from its session id when the caller holds only the row", () => {
    expect(isChatMadeBeforeMark(subagentChild074(PARENT), undefined, deps(MADE_BEFORE))).toBe(true);
  });

  it("never counts a chat made after the upgrade, one with no date, or an install with no upgrade time", () => {
    expect(isChatMadeBeforeMark(subagentChild074(PARENT), CHILD, deps(MADE_AFTER))).toBe(false);
    expect(isChatMadeBeforeMark(subagentChild074(PARENT), CHILD, deps(undefined))).toBe(false);
    expect(isChatMadeBeforeMark(subagentChild074(PARENT), CHILD, deps(MADE_BEFORE, null))).toBe(false);
  });

  it("never counts a restored chat that brought an older creation time", () => {
    const restored = { ...subagentChild074(PARENT), importedAt: Date.parse(MADE_AFTER) } as SessionEntry;
    expect(isChatMadeBeforeMark(restored, CHILD, deps(MADE_BEFORE))).toBe(false);
  });

  it("moves a restored old chat on Mai's conditions, as any chat not dated", async () => {
    const report = reportDeps();
    register({}, report, undefined, undefined, dating({ [CHILD]: MADE_BEFORE }));
    const restored = { ...subagentChild074(PARENT), importedAt: Date.parse(MADE_AFTER) } as SessionEntry;
    expect(resolveForRow(restored, "proj-studio", { sessionKey: CHILD }).poolId).toBe("studio");
    await settle();
    expect(noticeAt(report).message).toContain("moved from pool Client B to Studio");
  });

  it("stops the turn when a date can't be read, telling no one", async () => {
    const report = reportDeps();
    const failing: ChatDatingDeps = {
      markSince: () => {
        throw new Error("1p.db locked");
      },
      createdAtOf: () => MADE_BEFORE,
      keyOfSessionId: () => CHILD,
    };
    register({}, report, undefined, undefined, failing);
    // Not a reason to move the chat: the turn stops, paying from nothing.
    expect(resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD }).poolId).toBe(
      UNREADABLE_ACTIVE_POOL_ID,
    );
    await settle();
    expect(report.notify).not.toHaveBeenCalled();
  });
});

describe("review fixes", () => {
  const UNREADABLE_PROJECT: ActivePoolResolutionDeps = {
    ...POOL_DEPS,
    readProjectPoolPolicyStrict: () => ({ status: "unavailable", error: "1p.db locked" }),
  };

  it("pays from nothing when the project's pools can't be read and the chat's inherited pool is unmarked", () => {
    register({ [PARENT]: operatorParent("studio") });
    const resolved = resolveActivePoolForContext(
      { ...sessionRowPoolInput(subagentChild074(PARENT)), agentId: "main", projectId: "proj-studio" },
      UNREADABLE_PROJECT,
    );
    expect(resolved.poolId).toBe(UNREADABLE_ACTIVE_POOL_ID);
  });

  it("keeps the fenced Default for any other chat when the project's pools can't be read", () => {
    const resolved = resolveActivePoolForContext({ agentId: "main", projectId: "proj-studio" }, UNREADABLE_PROJECT);
    expect(resolved).toMatchObject({ poolId: DEFAULT_ACCOUNT_POOL_ID, storeUnavailableFenced: true });
  });

  it("never dates a row whose inherited pool this build wrote, even on a reused key", () => {
    const reused = { ...subagentChild074(PARENT), poolInheritedAt: Date.parse(MADE_AFTER) } as SessionEntry;
    expect(
      isChatMadeBeforeMark(reused, CHILD, {
        markSince: () => MARK_SINCE,
        createdAtOf: () => MADE_BEFORE,
        keyOfSessionId: () => CHILD,
      }),
    ).toBe(false);
  });

  it("reads the parents fresh on a paying turn, so the operator's change within 30 s counts", () => {
    const rows: Record<string, SessionEntry | Error> = { [PARENT]: operatorParent() };
    const clock = 1_000;
    const { readRow } = register(rows, reportDeps(), () => clock);
    const child = subagentChild074(PARENT);
    expect(rowPoolInheritedFromOperator(child)).toBe(true);
    rows[PARENT] = { ...operatorParent(), poolAssignedBy: "agent" } as SessionEntry;
    expect(sessionRowPoolInput(child, { sessionKey: CHILD }).sessionPoolInheritedFromOperator).toBeUndefined();
    expect(readRow).toHaveBeenCalledTimes(2);
  });
});

describe("a scheduled run's one answer", () => {
  /** What `resolveCronSession` hands the run: a row bound to the chat's key. A reset gives it a new session id. */
  function cronRow(row: SessionEntry, sessionId: string): SessionEntry {
    const entry = { ...row, sessionId } as SessionEntry;
    bindPayingSessionRowKey(entry, CHILD);
    return entry;
  }

  /** The run: its routing reads the row with no key, then its paying step after model selection. */
  function runJob(row: SessionEntry) {
    const context = cronRoutingContext({
      agentId: "main",
      sessionKey: CHILD,
      fromScheduler: true,
      ...sessionRowRoutingPoolInput(row),
      projectId: "proj-studio",
    });
    const paid = resolveActivePoolForContext(
      {
        sessionPoolId: context.poolId,
        ...(context.sessionPoolAssignedBy ? { sessionPoolAssignedBy: context.sessionPoolAssignedBy } : {}),
        ...(context.sessionPoolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
        ...(context.sessionPoolProofUnreadable ? { sessionPoolProofUnreadable: true as const } : {}),
        agentId: "main",
        projectId: "proj-studio",
      },
      POOL_DEPS,
    );
    notePayingTurnPool(row, { sessionKey: CHILD });
    return paid.poolId;
  }

  it("keeps an old chat on its pool after a daily reset gave it a new session id, and says kept once over two runs", async () => {
    const report = reportDeps();
    // Dated by the chat's key only: the new session id is in no store yet.
    const dates: ChatDatingDeps = {
      markSince: () => MARK_SINCE,
      createdAtOf: (key) => (key === CHILD ? MADE_BEFORE : undefined),
      keyOfSessionId: () => undefined,
    };
    register({}, report, undefined, undefined, dates);

    expect(runJob(cronRow(subagentChild074(PARENT), "s-reset-day-1"))).toBe("client-b");
    await settle();
    expect(runJob(cronRow(subagentChild074(PARENT), "s-reset-day-2"))).toBe("client-b");
    await settle();

    expect(report.notify).toHaveBeenCalledTimes(1);
    expect(noticeAt(report).message).toContain("keeps paying from pool Client B");
    expect(report.notifyChat).toHaveBeenCalledTimes(1);
  });

  it("pays from the pool the operator has just picked on the parent, though the chat was read moments before", async () => {
    const rows: Record<string, SessionEntry | Error> = {
      [PARENT]: { ...operatorParent(), poolAssignedBy: "agent" } as SessionEntry,
    };
    const { report } = register(rows, reportDeps(), () => 1_000);
    const child = subagentChild074(PARENT);
    // Opening the chat reads it (no key): not the operator's pick, so the reading is reused for 30 s.
    expect(rowPoolInheritedFromOperator(child)).toBe(false);
    rows[PARENT] = operatorParent();

    expect(runJob(cronRow(child, child.sessionId))).toBe("client-b");
    await settle();
    expect(report.notify).not.toHaveBeenCalled();
  });
});

describe("writing the mark once proven", () => {
  it("writes it on a paying turn, so the chat keeps its pool after the parent is deleted", async () => {
    const rows: Record<string, SessionEntry | Error> = {
      [PARENT]: operatorParent(),
      [CHILD]: subagentChild074(PARENT),
    };
    const { mark } = register(rows);

    sessionRowPoolInput(rows[CHILD] as SessionEntry, { sessionKey: CHILD });
    await settle();
    expect(mark.write).toHaveBeenCalledTimes(1);
    expect((rows[CHILD] as SessionEntry).poolInheritedFromOperator).toBe(true);

    delete rows[PARENT];
    expect(resolveForRow(rows[CHILD] as SessionEntry).poolId).toBe("client-b");
  });

  it("writes nothing on a read that doesn't pay", async () => {
    const rows: Record<string, SessionEntry | Error> = {
      [PARENT]: operatorParent(),
      [CHILD]: subagentChild074(PARENT),
    };
    const { mark } = register(rows);
    expect(resolveForRow(rows[CHILD] as SessionEntry).poolId).toBe("client-b");
    await settle();
    expect(mark.write).not.toHaveBeenCalled();
  });

  it("leaves a row that changed in the meantime alone", async () => {
    const rows: Record<string, SessionEntry | Error> = {
      [PARENT]: operatorParent(),
      [CHILD]: subagentChild074(PARENT),
    };
    const { mark } = register(rows);
    sessionRowPoolInput(rows[CHILD] as SessionEntry, { sessionKey: CHILD });
    rows[CHILD] = { ...(rows[CHILD] as SessionEntry), poolId: "studio", poolAssignedBy: "operator" };
    await settle();
    expect(mark.write).toHaveBeenCalledTimes(1);
    expect(rows[CHILD].poolInheritedFromOperator).toBeUndefined();
    expect(rows[CHILD].poolId).toBe("studio");
  });

  it("writes once while a write is still on its way, and changes nothing for the turn if it fails", async () => {
    const rows: Record<string, SessionEntry | Error> = {
      [PARENT]: operatorParent(),
      [CHILD]: subagentChild074(PARENT),
    };
    const failing = { write: vi.fn(async () => Promise.reject(new Error("sessions.db locked"))) };
    register(rows, reportDeps(), undefined, failing);
    const child = rows[CHILD] as SessionEntry;
    expect(sessionRowPoolInput(child, { sessionKey: CHILD }).sessionPoolInheritedFromOperator).toBe(true);
    expect(sessionRowPoolInput(child, { sessionKey: CHILD }).sessionPoolInheritedFromOperator).toBe(true);
    await settle();
    expect(failing.write).toHaveBeenCalledTimes(1);
    sessionRowPoolInput(child, { sessionKey: CHILD });
    await settle();
    expect(failing.write).toHaveBeenCalledTimes(2);
  });
});

describe("reading the parent from a real session store", () => {
  let root = "";
  let storePath = "";
  let databasePath = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "inherited-pool-proof-"));
    databasePath = path.join(root, "sessions.db");
    setSessionsDbPathForTests(databasePath);
    const dir = path.join(root, "agents", "main", "sessions");
    fs.mkdirSync(dir, { recursive: true });
    storePath = path.join(dir, "sessions.json");
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  function storeDeps(overrides: Partial<ReadRowStrictDeps> = {}): ReadRowStrictDeps {
    return {
      // The lenient read the gateway uses swallows faults, as `resolveSessionEntryByKey` does.
      lenient: (sessionKey) => ({
        entry: SessionStore.get(storePath, sessionKey),
        storePath,
        canonicalKey: sessionKey,
      }),
      strict: (at, sessionKey) => SessionStore.getStrict(at, sessionKey),
      ...overrides,
    };
  }

  function registerOnStore(deps: ReadRowStrictDeps, report = reportDeps(), dates: ChatDatingDeps = UNDATED) {
    setInheritedOperatorPoolProver(
      createInheritedOperatorPoolProver(
        { readRow: (key) => readRowStrict(key, deps) },
        report,
        { write: async () => false },
        dates,
      ),
    );
    return report;
  }

  it("keeps an old chat's pool for the turn when its parent row is corrupt, telling no one", async () => {
    await SessionStore.upsert(storePath, PARENT, operatorParent());
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(databasePath);
    database.prepare(`UPDATE sessions SET data_json = ? WHERE session_key = ?`).run("[]", PARENT);
    database.close();

    const report = registerOnStore(storeDeps(), reportDeps(), dating({ [CHILD]: MADE_BEFORE }));
    expect(resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD }).poolId).toBe("client-b");
    await settle();
    expect(report.notify).not.toHaveBeenCalled();
    expect(report.notifyChat).not.toHaveBeenCalled();
  });

  it("proves from a parent row in the store", async () => {
    await SessionStore.upsert(storePath, PARENT, operatorParent());
    registerOnStore(storeDeps());
    expect(resolveForRow(subagentChild074(PARENT)).poolId).toBe("client-b");
  });

  it("stops on a corrupt parent row instead of calling it gone", async () => {
    await SessionStore.upsert(storePath, PARENT, operatorParent());
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(databasePath);
    database.prepare(`UPDATE sessions SET data_json = ? WHERE session_key = ?`).run("[]", PARENT);
    database.close();

    const report = registerOnStore(storeDeps());
    expect(() => readRowStrict(PARENT, storeDeps())).toThrow();
    expect(resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD })).toMatchObject({
      poolId: UNREADABLE_ACTIVE_POOL_ID,
    });
    await settle();
    expect(report.notify).not.toHaveBeenCalled();
  });

  it("stops when the store can't be read", async () => {
    const report = registerOnStore(storeDeps({ strict: () => ({ state: "unavailable" }) }));
    expect(resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD })).toMatchObject({
      poolId: UNREADABLE_ACTIVE_POOL_ID,
    });
    await settle();
    expect(report.notify).not.toHaveBeenCalled();
  });

  it("calls a parent that really has no row gone, and tells the operator", async () => {
    await SessionStore.upsert(storePath, "agent:main:aa:someone-else", operatorParent());
    const report = registerOnStore(storeDeps());
    expect(readRowStrict(PARENT, storeDeps())).toBeUndefined();
    expect(resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD }).poolId).toBe("studio");
    await settle();
    expect(noticeAt(report).message).toContain("no longer exists");
  });
});

describe("telling the operator", () => {
  it("tells him once, on a turn, when an unproven pool is set aside", async () => {
    const report = reportDeps();
    register({}, report);
    const child = { ...subagentChild074(PARENT), title: "Quarterly numbers" } as SessionEntry;

    expect(resolveForRow(child, "proj-studio", { sessionKey: CHILD }).poolId).toBe("studio");
    await settle();
    resolveForRow(child, "proj-studio", { sessionKey: CHILD });
    await settle();

    expect(report.notify).toHaveBeenCalledTimes(1);
    const notice = noticeAt(report);
    expect(notice).toMatchObject({ sessionKey: CHILD, dedupeKey: `pool-moved:${CHILD}:client-b:inbox` });
    expect(notice.message).toContain('"Quarterly numbers" moved from pool Client B to Studio');
    expect(notice.message).toContain("no longer exists");
    expect(notice.message).toContain(
      "It doesn't pass Client B on to helpers it starts in project Studio Work from now on either. " +
        "To put it back, for the chat and the helpers it starts in project Studio Work after that, " +
        "open the chat's account pool, choose Inherit, then choose Client B and confirm.",
    );
    expect(report.warn).toHaveBeenCalledTimes(1);
    // The chat says so itself, once, before the inbox entry is raised.
    expect(report.notifyChat).toHaveBeenCalledTimes(1);
    expect(report.notifyChat.mock.calls[0]).toEqual([
      expect.objectContaining({ sessionKey: CHILD, idempotencyKey: `pool-moved:${CHILD}:client-b:chat` }),
    ]);
    // The page draws a system notice by its source (`ui/src/lib/system-entry-visibility.ts`), and the Inbox
    // files the entry under the chat's project.
    expect(report.notifyChat.mock.calls[0]?.[0]).toMatchObject({ event: "moved" });
    expect(notice).toMatchObject({ projectId: "proj-studio" });
    expect(String((report.notifyChat.mock.calls[0] as [{ text: string }])[0].text)).toContain(
      "now pays from pool Studio, not Client B",
    );
    expect(report.notifyChat.mock.calls[0]?.[0]).toMatchObject({
      text: expect.stringContaining(
        "It doesn't pass Client B on to helpers it starts in project Studio Work either, " +
          "unless the operator chooses Client B for it or the project allows Client B. " +
          "The operator has been told and can set it back.",
      ),
    });
    expect(report.notifyChat.mock.invocationCallOrder[0]).toBeLessThan(report.notify.mock.invocationCallOrder[0] ?? 0);
  });

  it("tries a notice again on a later paying turn when it couldn't be raised", async () => {
    const report = reportDeps();
    report.notify.mockRejectedValueOnce(new Error("inbox unavailable"));
    register({}, report);
    const child = subagentChild074(PARENT);

    resolveForRow(child, "proj-studio", { sessionKey: CHILD });
    await settle();
    // The chat was told; only the Inbox entry is still owed.
    expect([...report.claimed]).toEqual([`pool-moved:${CHILD}:client-b:chat`]);
    resolveForRow(child, "proj-studio", { sessionKey: CHILD });
    await settle();

    expect(report.notify).toHaveBeenCalledTimes(2);
    expect([...report.claimed].toSorted()).toEqual([
      `pool-moved:${CHILD}:client-b:chat`,
      `pool-moved:${CHILD}:client-b:inbox`,
    ]);
  });

  it("says nothing when the pool is only read, not paid from", async () => {
    const report = reportDeps();
    register({}, report);
    resolveForRow(subagentChild074(PARENT));
    await settle();
    expect(report.notify).not.toHaveBeenCalled();
  });

  it("names a parent that now uses another pool", async () => {
    const report = reportDeps();
    register({ [PARENT]: operatorParent("studio") }, report);
    resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD });
    await settle();
    expect(noticeAt(report).message).toContain("now uses another pool");
  });

  it("treats a parent pool nobody is recorded as picking as unproven, and tells him", async () => {
    const report = reportDeps();
    const unattributed = { sessionId: "s-parent", updatedAt: 1, poolId: "client-b" } as SessionEntry;
    register({ [PARENT]: unattributed }, report);
    expect(resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD }).poolId).toBe("studio");
    await settle();
    expect(noticeAt(report).message).toContain("has no record of who chose its pool");
  });

  it("tells an undated chat that moves off a pool an agent picked, and says nothing when the project allows the pool", async () => {
    const report = reportDeps();
    register({ [PARENT]: { ...operatorParent(), poolAssignedBy: "agent" } as SessionEntry }, report);
    expect(resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD }).poolId).toBe("studio");
    await settle();
    expect(report.notify).toHaveBeenCalledTimes(1);
    expect(noticeAt(report).message).toContain("chosen by an agent");

    const allowed = reportDeps();
    register({}, allowed);
    resolveForRow(subagentChild074(PARENT, "studio"), "proj-studio", { sessionKey: CHILD });
    await settle();
    expect(allowed.notify).not.toHaveBeenCalled();
  });

  it("says nothing for an unreadable parent", async () => {
    const report = reportDeps();
    register({ [PARENT]: new Error("sessions.db locked") }, report);
    resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD });
    await settle();
    expect(report.notify).not.toHaveBeenCalled();
  });

  /** A chat filed in a project with no pool settings; its new pool comes from the shared rule. */
  function bareReport(projectId = "proj-bare", agentPoolId?: string, overrides: Partial<UnprovenPoolReportDeps> = {}) {
    return reportDeps({
      readSessionProjectId: () => projectId,
      newPoolOf: (sessionKey, id) =>
        poolWithoutInherited(sessionKey, id, {
          readProjectPoolPolicyStrict: (policyId) => POLICIES[policyId] ?? { status: "absent" },
          readAgentPoolStrict: () => (agentPoolId ? { status: "present", poolId: agentPoolId } : { status: "absent" }),
          isPoolFenceSeen: () => true,
        }),
      ...overrides,
    });
  }

  it.each(["proj-bare", "proj-empty"])(
    "tells the chat and the operator once each when the chat moves to Default Pool in a project with no pool settings (%s)",
    async (projectId) => {
      const report = bareReport(projectId);
      register({}, report);
      const child = subagentChild074(PARENT);

      expect(resolveForRow(child, projectId, { sessionKey: CHILD }).poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
      await settle();
      expect(resolveForRow(child, projectId, { sessionKey: CHILD }).poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
      await settle();

      expect(report.notify).toHaveBeenCalledTimes(1);
      expect(noticeAt(report).message).toContain("moved from pool Client B to Default Pool");
      expect(noticeAt(report).message).toContain(`Client B isn't allowed in project ${projectId}`);
      expect(report.notifyChat).toHaveBeenCalledTimes(1);
      expect(report.notifyChat.mock.calls[0]?.[0]).toMatchObject({
        event: "moved",
        text: expect.stringContaining("now pays from pool Default Pool, not Client B"),
      });
    },
  );

  it("tells a chat that already paid from Default Pool without a notice, on its next paying turn", async () => {
    const child = subagentChild074(PARENT);
    setInheritedOperatorPoolProver(undefined);
    expect(resolveForRow(child, "proj-bare", { sessionKey: CHILD }).poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);

    const report = bareReport();
    register({}, report);
    for (let turn = 0; turn < 2; turn += 1) {
      expect(resolveForRow(child, "proj-bare", { sessionKey: CHILD }).poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
      await settle();
    }
    expect(report.notify).toHaveBeenCalledTimes(1);
    expect(report.notifyChat).toHaveBeenCalledTimes(1);
  });

  it("says an older chat keeps its pool in a project with no pool settings", async () => {
    const report = bareReport();
    register({}, report, undefined, undefined, dating({ [CHILD]: MADE_BEFORE }));
    expect(resolveForRow(subagentChild074(PARENT), "proj-bare", { sessionKey: CHILD }).poolId).toBe("client-b");
    await settle();
    expect(report.notify).toHaveBeenCalledTimes(1);
    expect(noticeAt(report).message).toContain("keeps paying from pool Client B");
    expect(report.notifyChat.mock.calls[0]?.[0]).toMatchObject({ event: "kept" });
  });

  it("says nothing in a project with no pool settings when no payer changes or none can be named", async () => {
    const policyUnread = bareReport("proj-bare", undefined, { readProjectPolicy: () => ({ status: "unavailable" }) });
    const newPoolUnread = bareReport("proj-bare", undefined, { newPoolOf: () => undefined });
    const child = subagentChild074(PARENT);
    const cases: Array<[string, ReportDouble, SessionEntry, string]> = [
      ["inherited Default Pool", bareReport(), subagentChild074(PARENT, DEFAULT_ACCOUNT_POOL_ID), CHILD],
      ["the agent's own pool is the same", bareReport("proj-bare", "client-b"), child, CHILD],
      ["policy unread", policyUnread, child, CHILD],
      ["new pool unread", newPoolUnread, child, CHILD],
      ["coding-harness chat", bareReport(), harnessChild074(PARENT), HARNESS_CHILD],
    ];
    for (const [name, report, row, sessionKey] of cases) {
      register({}, report);
      sessionRowPoolInput(row, { sessionKey });
      await settle();
      expect(report.notify, name).not.toHaveBeenCalled();
      expect(report.notifyChat, name).not.toHaveBeenCalled();
      expect(report.claimed.size, name).toBe(0);
    }
  });

  it("tells a chat made today that it moved, on the first paying turn that can read its project", async () => {
    let unread = true;
    const report = bareReport("proj-bare", undefined, {
      readProjectPolicy: () => ({ status: unread ? "unavailable" : "absent" }),
    });
    register({}, report);
    const child = { ...subagentChild074(PARENT), poolInheritedAt: Date.parse(MADE_AFTER) } as SessionEntry;
    sessionRowPoolInput(child, { sessionKey: CHILD });
    await settle();
    expect(report.notify).not.toHaveBeenCalled();

    unread = false;
    for (let turn = 0; turn < 2; turn += 1) {
      sessionRowPoolInput(child, { sessionKey: CHILD });
      await settle();
    }
    expect(report.notify).toHaveBeenCalledTimes(1);
    expect(report.notifyChat).toHaveBeenCalledTimes(1);
  });

  it("names the agent's own pool when the chat moves to that one", async () => {
    const report = bareReport("proj-bare", "studio");
    register({}, report);
    sessionRowPoolInput(subagentChild074(PARENT), { sessionKey: CHILD });
    await settle();
    expect(noticeAt(report).message).toContain("moved from pool Client B to Studio");
  });

  it.each([
    ["an agent set", "agent" as const, "an agent set it"],
    ["nobody is recorded as setting", undefined, "there is no record of who set it"],
  ])("tells the chat and the operator once each when a pool %s is set aside", async (_name, poolAssignedBy, cause) => {
    const report = bareReport();
    const { readRow } = register({}, report);
    const row = { sessionId: "s-own", updatedAt: 1, poolId: "client-b", poolAssignedBy } as SessionEntry;
    for (let turn = 0; turn < 2; turn += 1) {
      expect(resolveForRow(row, "proj-bare", { sessionKey: CHILD }).poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
      await settle();
    }
    expect(report.notify).toHaveBeenCalledTimes(1);
    expect(noticeAt(report).message).toContain("moved from pool Client B to Default Pool");
    expect(noticeAt(report).message).toContain(cause);
    expect(noticeAt(report).message).not.toContain("inherited");
    expect(report.notifyChat).toHaveBeenCalledTimes(1);
    expect(report.notifyChat.mock.calls[0]?.[0]).toMatchObject({
      event: "moved",
      text: expect.stringContaining(cause),
    });
    expect(readRow).not.toHaveBeenCalled();
  });

  it("says nothing about a pool set on the chat that stays, is only read, or belongs to a coding-harness chat", async () => {
    const own = (poolId: string, poolAssignedBy?: "agent" | "operator") =>
      ({ sessionId: "s-own", updatedAt: 1, poolId, poolAssignedBy }) as SessionEntry;
    const cases: Array<[string, ReportDouble, SessionEntry, { sessionKey: string } | undefined]> = [
      ["the operator's own pick", bareReport(), own("client-b", "operator"), { sessionKey: CHILD }],
      ["Default Pool", bareReport(), own(DEFAULT_ACCOUNT_POOL_ID, "agent"), { sessionKey: CHILD }],
      ["a pool the project allows", bareReport("proj-studio"), own("studio", "agent"), { sessionKey: CHILD }],
      ["the agent's own pool is the same", bareReport("proj-bare", "client-b"), own("client-b"), { sessionKey: CHILD }],
      ["only read", bareReport(), own("client-b", "agent"), undefined],
      ["coding-harness chat", bareReport(), own("client-b", "agent"), { sessionKey: HARNESS_CHILD }],
    ];
    for (const [name, report, row, turn] of cases) {
      register({}, report);
      sessionRowPoolInput(row, turn);
      await settle();
      expect(report.notify, name).not.toHaveBeenCalled();
      expect(report.notifyChat, name).not.toHaveBeenCalled();
    }
  });

  it("names no new pool when the agent's binding can't be read", () => {
    expect(
      poolWithoutInherited(CHILD, "proj-bare", {
        readProjectPoolPolicyStrict: () => ({ status: "absent" }),
        readAgentPoolStrict: () => ({ status: "unavailable" }),
        isPoolFenceSeen: () => true,
      }),
    ).toBeUndefined();
  });

  it("doesn't tell him again once a notice was raised, even from a new process", async () => {
    const report = reportDeps();
    report.claimed.add(`pool-moved:${TEAM_CHILD}:client-b:chat`);
    report.claimed.add(`pool-moved:${TEAM_CHILD}:client-b:inbox`);
    register({}, report);
    sessionRowPoolInput(teammate074(PARENT), { sessionKey: TEAM_CHILD });
    await settle();
    expect(report.notify).not.toHaveBeenCalled();
  });

  it("never lets a failing notice change the payer", async () => {
    const report = reportDeps({
      isClaimed: () => {
        throw new Error("1p.db locked");
      },
    });
    register({}, report);
    expect(resolveForRow(subagentChild074(PARENT), "proj-studio", { sessionKey: CHILD }).poolId).toBe("studio");
    await settle();
  });

  it("reads rows as stored when no prover is registered", () => {
    setInheritedOperatorPoolProver(undefined);
    expect(sessionRowPoolInput(subagentChild074(GRANDCHILD))).toEqual({
      sessionPoolId: "client-b",
      sessionPoolAssignedBy: "inherited",
    });
  });
});
