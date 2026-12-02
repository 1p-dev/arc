import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addSubagentRunForTests, resetSubagentRegistryForTests } from "../agents/subagent-registry.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache, writeConfigFile } from "../config/config.js";
import { whenOwnerDisplaySecretPersisted } from "../config/io.js";
import { SessionStore, type SessionEntry } from "../config/sessions.js";
import { dbReplaceAllEntries, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { clearSessionStoreTargetsCache } from "../config/sessions/targets.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { setTrashProofCaptureForTests, trashChatRestoreTree } from "../trash/chat-trash.js";
import { deleteTrashItems, putTrashItem } from "../trash/store.js";
import { CHAT_TRASH_TYPE, type TrashItemInput } from "../trash/types.js";
import { loadSessionGroup, loadSessionGroupCooperatively } from "./session-utils.js";

type QueryCounts = {
  leadQueries: number;
  trashQueries: number;
};

/**
 * Count actual SQLite `.all()` / `.get()` executions against `idx_sessions_lead`
 * and `trash_index`, including cached prepared statements (`stmt(s, sql)`).
 */
function spySqliteQueries(): { counts: QueryCounts; reset: () => void; restore: () => void } {
  const counts: QueryCounts = { leadQueries: 0, trashQueries: 0 };
  const originalPrepare = Reflect.get(DatabaseSync.prototype, "prepare") as (
    this: DatabaseSync,
    sql: string,
  ) => ReturnType<DatabaseSync["prepare"]>;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
    this: DatabaseSync,
    sql: string,
  ) {
    const stmt = originalPrepare.call(this, sql);
    const isLead = sql.includes("idx_sessions_lead");
    const isTrash = sql.includes("trash_index");
    if (!isLead && !isTrash) {
      return stmt;
    }
    const origAll = stmt.all.bind(stmt);
    const origGet = stmt.get.bind(stmt);
    stmt.all = ((...args: Parameters<typeof stmt.all>) => {
      if (isLead) {
        counts.leadQueries += 1;
      }
      if (isTrash) {
        counts.trashQueries += 1;
      }
      return origAll(...args);
    }) as typeof stmt.all;
    stmt.get = ((...args: Parameters<typeof stmt.get>) => {
      if (isLead) {
        counts.leadQueries += 1;
      }
      if (isTrash) {
        counts.trashQueries += 1;
      }
      return origGet(...args);
    }) as typeof stmt.get;
    return stmt;
  });
  return {
    counts,
    reset: () => {
      counts.leadQueries = 0;
      counts.trashQueries = 0;
    },
    restore: () => {
      spy.mockRestore();
    },
  };
}

function chatTrashInput(sessionKey: string, sessionId: string, parentKey: string | null): TrashItemInput {
  return {
    entityType: CHAT_TRASH_TYPE,
    entityKey: sessionKey,
    parentKey,
    parentRelation: parentKey ? "spawnedBy" : null,
    projectId: DEFAULT_PROJECT_ID,
    title: sessionKey,
    deletedAt: "2026-12-02T12:00:00.000Z",
    snapshot: {
      version: 1,
      capturedAt: "2026-12-02T12:00:00.000Z",
      sessionKey,
      agentId: "main",
      currentSessionId: sessionId,
      parent: parentKey ? { key: parentKey, relation: "spawnedBy" } : null,
      generationIds: [sessionId],
      generations: [],
      lineageStatus: "complete",
      missing: [],
      probeErrors: [],
      issues: [],
    },
  };
}

describe("session_group.get depth-batched BFS, coalescing, and invalidation (T-1202 Step 3)", () => {
  afterEach(() => {
    vi.useRealTimers();
    setTrashProofCaptureForTests(null);
    closeChatCatalogDbForTests();
    setChatCatalogDbPathForTests(null);
    setSessionsDbPathForTests(null);
    clearConfigCache();
    clearSessionStoreTargetsCache();
    resetSubagentRegistryForTests({ persist: false });
  });

  it("walks a 414-node, 4-level tree in <=5 batched SQLite queries and coalesces 5 concurrent tabs", async () => {
    clearConfigCache();
    clearSessionStoreTargetsCache();
    resetSubagentRegistryForTests({ persist: false });

    const sqliteSpy = spySqliteQueries();
    const findChildrenSpy = vi.spyOn(SessionStore, "findChildren");
    try {
      await withStateDirEnv("session-group-414-", async ({ stateDir }) => {
        setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
        setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));

        const agents = ["main", "arc-manager", "arc-coder", "agy-pc", "ops-manager"];
        await writeConfigFile({
          session: {
            mainKey: "main",
            store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
          },
          agents: { list: agents.map((id, i) => (i === 0 ? { id, default: true } : { id })) },
        });
        clearConfigCache();

        await Promise.all(
          agents.map((id) => fs.mkdir(path.join(stateDir, "agents", id, "sessions"), { recursive: true })),
        );

        // Build a 414-node, 4-level tree (1 + 13 + 80 + 320 = 414) spread across the 5 agents,
        // plus 1,000 unrelated background sessions to prove zero full scans.
        const byAgent = new Map<string, Record<string, SessionEntry>>(agents.map((id) => [id, {}]));
        const rootKey = "agent:main:aa:arc-414-root";
        byAgent.get("main")![rootKey] = { sessionId: "root-sid", updatedAt: 1000 };

        const level1: string[] = [];
        for (let i = 0; i < 13; i += 1) {
          const agent = agents[(i % (agents.length - 1)) + 1];
          const key = `agent:${agent}:subagent:d1-${i}`;
          level1.push(key);
          byAgent.get(agent)![key] = { sessionId: `d1-sid-${i}`, updatedAt: 1001 + i, reportsTo: rootKey };
        }

        const level2: string[] = [];
        for (let i = 0; i < 80; i += 1) {
          const agent = agents[i % agents.length];
          const parent = level1[i % level1.length];
          const key = `agent:${agent}:subagent:d2-${i}`;
          level2.push(key);
          byAgent.get(agent)![key] = { sessionId: `d2-sid-${i}`, updatedAt: 2000 + i, reportsTo: parent };
        }

        for (let i = 0; i < 320; i += 1) {
          const agent = agents[i % agents.length];
          const parent = level2[i % level2.length];
          const key = `agent:${agent}:acp:d3-${i}`;
          byAgent.get(agent)![key] = { sessionId: `d3-sid-${i}`, updatedAt: 3000 + i, reportsTo: parent };
        }

        for (let i = 0; i < 1_000; i += 1) {
          const agent = agents[i % agents.length];
          const key = `agent:${agent}:unrelated-${i}`;
          byAgent.get(agent)![key] = { sessionId: `unrelated-sid-${i}`, updatedAt: 500 + i };
        }

        for (const [agent, store] of byAgent) {
          dbReplaceAllEntries(path.join(stateDir, "agents", agent, "sessions", "sessions.json"), store);
        }

        // Warm store targets once (as the live gateway has).
        const warm = loadSessionGroup(rootKey);
        expect(warm?.members).toHaveLength(414);

        // 1. Measure one uncached synchronous walk: <=5 lead queries and <=5 trash queries (not 414!).
        sqliteSpy.reset();
        findChildrenSpy.mockClear();
        const syncResult = loadSessionGroup(rootKey);
        expect(syncResult?.members).toHaveLength(414);
        expect(sqliteSpy.counts.leadQueries).toBeGreaterThanOrEqual(4);
        expect(sqliteSpy.counts.leadQueries).toBeLessThanOrEqual(5);
        expect(sqliteSpy.counts.trashQueries).toBeLessThanOrEqual(5);
        expect(findChildrenSpy).not.toHaveBeenCalled();

        // 2. Five concurrent cooperative calls (5-tab burst) coalesce into ONE traversal.
        sqliteSpy.reset();
        const concurrent = await Promise.all(Array.from({ length: 5 }, () => loadSessionGroupCooperatively(rootKey)));
        for (const res of concurrent) {
          expect(res?.members).toHaveLength(414);
          expect(res?.rootKey).toBe(rootKey);
          expect(res?.activeKey).toBe(rootKey);
        }
        expect(sqliteSpy.counts.leadQueries).toBeLessThanOrEqual(5);
        expect(sqliteSpy.counts.trashQueries).toBeLessThanOrEqual(5);

        // 3. Immediate sequential repeat serves from cache with ZERO SQLite queries.
        sqliteSpy.reset();
        const cachedHit = await loadSessionGroupCooperatively(rootKey);
        expect(cachedHit?.members).toHaveLength(414);
        expect(sqliteSpy.counts.leadQueries).toBe(0);
        expect(sqliteSpy.counts.trashQueries).toBe(0);

        // 4. Different activeKey never returns the root's activeKey.
        const childView = await loadSessionGroupCooperatively(level1[0]);
        expect(childView?.rootKey).toBe(rootKey);
        expect(childView?.activeKey).toBe(level1[0]);
        expect(childView?.members).toHaveLength(414);

        // 5. sessions.db write invalidates the cache immediately.
        const extraChild = "agent:main:subagent:added-415";
        await SessionStore.upsert(path.join(stateDir, "agents", "main", "sessions", "sessions.json"), extraChild, {
          sessionId: "added-415-sid",
          updatedAt: 9999,
          reportsTo: rootKey,
        });
        const afterAdd = await loadSessionGroupCooperatively(rootKey);
        expect(afterAdd?.members).toHaveLength(415);
        expect(afterAdd?.members.some((m) => m.key === extraChild)).toBe(true);

        // 6. trash_index write invalidates immediately, and activeKey / includeTrashed never cross-contaminate.
        putTrashItem(chatTrashInput(extraChild, "added-415-sid", rootKey));
        const afterTrashRoot = await loadSessionGroupCooperatively(rootKey);
        expect(afterTrashRoot?.members).toHaveLength(414);
        expect(afterTrashRoot?.members.some((m) => m.key === extraChild)).toBe(false);

        // Asking with includeTrashed: true still sees the trashed child.
        const afterTrashAll = await loadSessionGroupCooperatively(rootKey, { includeTrashed: true });
        expect(afterTrashAll?.members).toHaveLength(415);

        // Asking with the trashed child as activeKey keeps its own activePath without poisoning rootKey's cache.
        const trashedActive = await loadSessionGroupCooperatively(extraChild);
        expect(trashedActive?.activeKey).toBe(extraChild);
        expect(trashedActive?.members.some((m) => m.key === extraChild)).toBe(true);
        const rootStillClean = await loadSessionGroupCooperatively(rootKey);
        expect(rootStillClean?.members).toHaveLength(414);

        // Restoring from trash invalidates immediately.
        deleteTrashItems(CHAT_TRASH_TYPE, [extraChild]);
        const afterRestore = await loadSessionGroupCooperatively(rootKey);
        expect(afterRestore?.members).toHaveLength(415);

        // 7. Subagent registry mutation invalidates immediately.
        const subagentChild = "agent:main:subagent:live-run-child";
        addSubagentRunForTests({
          runId: "step3-run-1",
          childSessionKey: subagentChild,
          controllerSessionKey: rootKey,
          requesterSessionKey: rootKey,
          requesterDisplayKey: rootKey,
          task: "step3 cache invalidation",
          cleanup: "keep",
          createdAt: 10_000,
          endedAt: 10_005,
        });
        const afterSubagent = await loadSessionGroupCooperatively(rootKey);
        expect(afterSubagent?.members).toHaveLength(416);
        expect(afterSubagent?.members.some((m) => m.key === subagentChild)).toBe(true);

        await whenOwnerDisplaySecretPersisted();
      });
    } finally {
      sqliteSpy.restore();
      findChildrenSpy.mockRestore();
    }
  });

  it("invalidates the session_group cache immediately when trashChatRestoreTree restores an unlabelled child", async () => {
    clearConfigCache();
    clearSessionStoreTargetsCache();
    resetSubagentRegistryForTests({ persist: false });

    await withStateDirEnv("session-group-restore-", async ({ stateDir }) => {
      setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
      setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));

      await writeConfigFile({
        session: {
          mainKey: "main",
          store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
        },
        agents: { list: [{ id: "main", default: true }] },
      });
      clearConfigCache();
      await fs.mkdir(path.join(stateDir, "agents", "main", "sessions"), { recursive: true });

      const rootKey = "agent:main:aa:restore-root";
      const childKey = "agent:main:subagent:restore-child";
      dbReplaceAllEntries(path.join(stateDir, "agents", "main", "sessions", "sessions.json"), {
        [rootKey]: { sessionId: "restore-root-sid", updatedAt: 100 },
        // Unlabelled child: restoring touches trash_index directly and writes nothing to sessions.db.
        [childKey]: { sessionId: "restore-child-sid", updatedAt: 101, spawnedBy: rootKey },
      });

      putTrashItem(chatTrashInput(childKey, "restore-child-sid", rootKey));
      setTrashProofCaptureForTests(
        (params) =>
          ({
            version: 1,
            capturedAt: "2026-12-02T12:00:00.000Z",
            sessionKey: params.sessionKey,
            agentId: params.agentId,
            currentSessionId: params.currentSessionId,
            parent:
              params.parentKey && params.parentRelation
                ? { key: params.parentKey, relation: params.parentRelation }
                : null,
            generationIds: [params.currentSessionId],
            generations: [
              {
                sessionId: params.currentSessionId,
                variants: [{ kind: "live", path: `${params.currentSessionId}.jsonl`, size: 64 }],
              },
            ],
            lineageStatus: "complete",
            missing: [],
            probeErrors: [],
            issues: [],
          }) as never,
      );

      // Warm the cooperative cache while child is in Trash: only root is visible.
      const beforeRestore = await loadSessionGroupCooperatively(rootKey);
      expect(beforeRestore?.members.map((m) => m.key)).toEqual([rootKey]);

      // Real restore path (direct SQL DELETE FROM trash_index inside trashChatRestoreTree).
      const restored = trashChatRestoreTree(childKey);
      expect(restored).toEqual([childKey]);

      // Immediate refetch must see the restored child rather than the stale cached tree.
      const afterRestore = await loadSessionGroupCooperatively(rootKey);
      expect(afterRestore?.members.map((m) => m.key).toSorted()).toEqual([rootKey, childKey].toSorted());

      await whenOwnerDisplaySecretPersisted();
    });
  });
});
