import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { addSubagentRunForTests, resetSubagentRegistryForTests } from "../agents/subagent-registry.js";
import type { SubagentRunRecord } from "../agents/subagent-registry.types.js";
import { clearConfigCache, writeConfigFile } from "../config/config.js";
import { whenOwnerDisplaySecretPersisted } from "../config/io.js";
import { saveSessionStore, type SessionEntry } from "../config/sessions.js";
import { dbReplaceAllEntries, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { clearSessionStoreTargetsCache, resolveAllAgentSessionStoreTargetsSync } from "../config/sessions/targets.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { loadSessionGroup, loadSessionGroupCooperatively } from "./session-utils.js";

/**
 * A session_group.get costs what its group holds, not what the instance holds
 * (whole-scan audit row 2: 15,889 slow calls, 1,467 s a day on mai). Each walk
 * used to copy every sub-agent run the instance ever recorded and rediscover
 * every agent's session store; a walk of a small group now reads neither.
 */

const HISTORY_RUNS = 2_000;
const OTHER_AGENTS = 40;

test("a group walk reads its own runs and no agent folder, however large the instance", async () => {
  clearConfigCache();
  clearSessionStoreTargetsCache();
  resetSubagentRegistryForTests({ persist: false });
  await withStateDirEnv("session-group-cost-", async ({ stateDir }) => {
    setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
    try {
      await writeConfigFile({
        session: {
          mainKey: "main",
          store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
        },
        agents: { list: [{ id: "main", default: true }] },
      });
      clearConfigCache();
      for (let index = 0; index < OTHER_AGENTS; index += 1) {
        await fs.mkdir(path.join(stateDir, "agents", `other-${index}`, "sessions"), { recursive: true });
      }
      const rootKey = "agent:main:group-root";
      const store: Record<string, SessionEntry> = { [rootKey]: { sessionId: "root", updatedAt: 1 } };
      for (let index = 0; index < 5; index += 1) {
        store[`agent:main:group-child-${index}`] = {
          sessionId: `child-${index}`,
          updatedAt: 2,
          spawnedBy: rootKey,
        };
      }
      await saveSessionStore(path.join(stateDir, "agents", "main", "sessions", "sessions.json"), store);

      let runReads = 0;
      const counted = (record: SubagentRunRecord): SubagentRunRecord => {
        const child = record.childSessionKey;
        Object.defineProperty(record, "childSessionKey", {
          enumerable: true,
          configurable: true,
          get: () => {
            runReads += 1;
            return child;
          },
        });
        return record;
      };
      const runRecord = (runId: string, child: string, controller: string, createdAt: number): SubagentRunRecord =>
        counted({
          runId,
          childSessionKey: child,
          controllerSessionKey: controller,
          requesterSessionKey: controller,
          requesterDisplayKey: controller,
          task: "t",
          cleanup: "keep",
          createdAt,
          // Ended, so a row's runtime does not move between two walks.
          endedAt: createdAt + 1,
        });
      // The group's own run: a sub-agent the store does not link.
      addSubagentRunForTests(runRecord("group-run", "agent:main:subagent:helper", rootKey, 5));
      // The instance's run history, none of it in this group.
      for (let index = 0; index < HISTORY_RUNS; index += 1) {
        addSubagentRunForTests(
          runRecord(`history-${index}`, `agent:main:subagent:old-${index}`, `agent:main:old-${index % 20}`, index),
        );
      }

      // A live install whose agents folder has not changed in the last seconds.
      const past = new Date(Date.now() - 60 * 60_000);
      await fs.utimes(path.join(stateDir, "agents"), past, past);

      const first = loadSessionGroup(rootKey);
      expect(first?.members.map((member) => member.key).toSorted()).toEqual(
        [
          rootKey,
          "agent:main:subagent:helper",
          ...Array.from({ length: 5 }, (_, index) => `agent:main:group-child-${index}`),
        ].toSorted(),
      );

      runReads = 0;
      const readdir = vi.spyOn(fsSync, "readdirSync");
      try {
        for (let call = 0; call < 3; call += 1) {
          const again = await loadSessionGroupCooperatively(rootKey);
          expect(again).toEqual(first);
        }
        // Per walk: the group's own run, read for its link and its row; never the history.
        expect(runReads).toBeLessThanOrEqual(3 * 4);
        expect(readdir).not.toHaveBeenCalled();
      } finally {
        readdir.mockRestore();
      }
    } finally {
      setSessionsDbPathForTests(null);
      clearConfigCache();
      clearSessionStoreTargetsCache();
      resetSubagentRegistryForTests({ persist: false });
    }
  });
});

function createCountedRunRecord(
  onRead: () => void,
  runId: string,
  child: string,
  controller: string,
  createdAt: number,
): SubagentRunRecord {
  const record: SubagentRunRecord = {
    runId,
    childSessionKey: child,
    controllerSessionKey: controller,
    requesterSessionKey: controller,
    requesterDisplayKey: controller,
    task: "t",
    cleanup: "keep",
    createdAt,
    endedAt: createdAt + 1,
  };
  Object.defineProperty(record, "childSessionKey", {
    enumerable: true,
    configurable: true,
    get: () => {
      onRead();
      return child;
    },
  });
  return record;
}

async function withConfigCacheMs<T>(value: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.PLAYER_ONE_CONFIG_CACHE_MS;
  process.env.PLAYER_ONE_CONFIG_CACHE_MS = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_CACHE_MS;
    } else {
      process.env.PLAYER_ONE_CONFIG_CACHE_MS = previous;
    }
  }
}

test("a group walk reads no agent folder with PLAYER_ONE_CONFIG_CACHE_MS=0, 1, and under concurrent load", async () => {
  for (const cacheMs of ["0", "1"]) {
    await withConfigCacheMs(cacheMs, async () => {
      clearConfigCache();
      clearSessionStoreTargetsCache();
      resetSubagentRegistryForTests({ persist: false });
      await withStateDirEnv(`session-group-cost-cache-${cacheMs}-`, async ({ stateDir }) => {
        setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
        try {
          await writeConfigFile({
            session: {
              mainKey: "main",
              store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
            },
            agents: { list: [{ id: "main", default: true }] },
          });
          clearConfigCache();
          await Promise.all(
            Array.from({ length: OTHER_AGENTS }, (_, index) =>
              fs.mkdir(path.join(stateDir, "agents", `other-${index}`, "sessions"), { recursive: true }),
            ),
          );
          const rootKey = "agent:main:group-root";
          await saveSessionStore(path.join(stateDir, "agents", "main", "sessions", "sessions.json"), {
            [rootKey]: { sessionId: "root", updatedAt: 1 },
            "agent:main:group-child-0": { sessionId: "child-0", updatedAt: 2, spawnedBy: rootKey },
          });
          const past = new Date(Date.now() - 60 * 60_000);
          await fs.utimes(path.join(stateDir, "agents"), past, past);

          const first = loadSessionGroup(rootKey);
          expect(first?.members.map((member) => member.key).toSorted()).toEqual(
            [rootKey, "agent:main:group-child-0"].toSorted(),
          );

          // Wait past 1 ms so PLAYER_ONE_CONFIG_CACHE_MS=1 also forces fresh loadConfig() objects.
          if (cacheMs === "1") {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }

          const readdir = vi.spyOn(fsSync, "readdirSync");
          try {
            const concurrent = await Promise.all(
              Array.from({ length: 8 }, () => loadSessionGroupCooperatively(rootKey)),
            );
            for (const result of concurrent) {
              expect(result).toEqual(first);
            }
            expect(readdir).not.toHaveBeenCalled();
          } finally {
            readdir.mockRestore();
          }
        } finally {
          await whenOwnerDisplaySecretPersisted();
          setSessionsDbPathForTests(null);
          clearConfigCache();
          clearSessionStoreTargetsCache();
          resetSubagentRegistryForTests({ persist: false });
        }
      });
    });
  }
});

// Real mai shape: 216 agent folders (81 configured), 10,227 sessions across agents, 4,000 subagent runs.
const MAI_AGENT_FOLDERS = 216;
const MAI_CONFIGURED_AGENTS = 81;
const MAI_TOTAL_SESSIONS = 10_227;
const MAI_HISTORY_RUNS = 4_000;

test(
  "proves bounded group-walk cost on a mai-shaped fixture (216 agents, 10,227 sessions, 4,000 runs) with PLAYER_ONE_CONFIG_CACHE_MS=0",
  { timeout: 30_000 },
  async () => {
    await withConfigCacheMs("0", async () => {
      clearConfigCache();
      clearSessionStoreTargetsCache();
      resetSubagentRegistryForTests({ persist: false });
      await withStateDirEnv("session-group-mai-shape-", async ({ stateDir }) => {
        setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
        try {
          const agentIds = ["main", ...Array.from({ length: MAI_AGENT_FOLDERS - 1 }, (_, i) => `agent-${i + 1}`)];
          const cfgAgents = agentIds
            .slice(0, MAI_CONFIGURED_AGENTS)
            .map((id, index) => (index === 0 ? { id, default: true } : { id }));
          const storeTemplate = path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json");
          const cfg = {
            session: {
              mainKey: "main",
              store: storeTemplate,
            },
            agents: { list: cfgAgents },
          };
          await writeConfigFile(cfg);
          clearConfigCache();

          await Promise.all(
            agentIds.map((agentId) =>
              fs.mkdir(path.join(stateDir, "agents", agentId, "sessions"), { recursive: true }),
            ),
          );

          const rootKey = "agent:main:mai-group-root";
          const basePerAgent = Math.floor(MAI_TOTAL_SESSIONS / MAI_AGENT_FOLDERS);
          let remainder = MAI_TOTAL_SESSIONS - basePerAgent * MAI_AGENT_FOLDERS;
          let insertedSessions = 0;

          for (const agentId of agentIds) {
            const count = basePerAgent + (remainder > 0 ? 1 : 0);
            if (remainder > 0) {
              remainder -= 1;
            }
            const store: Record<string, SessionEntry> = {};
            let start = 0;
            if (agentId === "main") {
              store[rootKey] = { sessionId: "mai-root", updatedAt: 100 };
              for (let c = 0; c < 5; c += 1) {
                store[`agent:main:mai-group-child-${c}`] = {
                  sessionId: `mai-child-${c}`,
                  updatedAt: 101 + c,
                  spawnedBy: rootKey,
                };
              }
              start = 6;
            }
            for (let s = start; s < count; s += 1) {
              store[`agent:${agentId}:sess-${s}`] = {
                sessionId: `${agentId}-s-${s}`,
                updatedAt: 10 + s,
              };
            }
            insertedSessions += Object.keys(store).length;
            dbReplaceAllEntries(path.join(stateDir, "agents", agentId, "sessions", "sessions.json"), store);
          }
          expect(insertedSessions).toBe(MAI_TOTAL_SESSIONS);

          let runReads = 0;
          const bumpRead = () => {
            runReads += 1;
          };
          addSubagentRunForTests(
            createCountedRunRecord(bumpRead, "mai-group-run", "agent:main:subagent:mai-helper", rootKey, 5000),
          );
          for (let index = 0; index < MAI_HISTORY_RUNS; index += 1) {
            addSubagentRunForTests(
              createCountedRunRecord(
                bumpRead,
                `mai-history-${index}`,
                `agent:main:subagent:old-${index}`,
                `agent:main:old-${index % 50}`,
                index,
              ),
            );
          }

          const past = new Date(Date.now() - 60 * 60_000);
          await fs.utimes(path.join(stateDir, "agents"), past, past);

          const first = loadSessionGroup(rootKey);
          expect(first?.members.map((member) => member.key).toSorted()).toEqual(
            [
              rootKey,
              "agent:main:subagent:mai-helper",
              ...Array.from({ length: 5 }, (_, c) => `agent:main:mai-group-child-${c}`),
            ].toSorted(),
          );

          runReads = 0;
          const readdir = vi.spyOn(fsSync, "readdirSync");
          const realpath = vi.spyOn(fsSync.realpathSync, "native");
          const lstat = vi.spyOn(fsSync, "lstatSync");
          try {
            // 10 concurrent + 5 sequential group walks with PLAYER_ONE_CONFIG_CACHE_MS=0
            const concurrent = await Promise.all(
              Array.from({ length: 10 }, () => loadSessionGroupCooperatively(rootKey)),
            );
            for (const res of concurrent) {
              expect(res).toEqual(first);
            }
            for (let i = 0; i < 5; i += 1) {
              expect(await loadSessionGroupCooperatively(rootKey)).toEqual(first);
            }
            expect(runReads).toBeLessThanOrEqual(15 * 4);
            expect(readdir).not.toHaveBeenCalled();
            expect(realpath).not.toHaveBeenCalled();
            expect(lstat).not.toHaveBeenCalled();
          } finally {
            readdir.mockRestore();
            realpath.mockRestore();
            lstat.mockRestore();
          }

          // New agent created and removed are still seen immediately.
          await fs.mkdir(path.join(stateDir, "agents", "agent-216", "sessions"), { recursive: true });
          const afterAdd = resolveAllAgentSessionStoreTargetsSync(cfg);
          expect(afterAdd.some((target) => target.agentId === "agent-216")).toBe(true);

          await fs.utimes(path.join(stateDir, "agents"), past, past);
          expect(resolveAllAgentSessionStoreTargetsSync(cfg).some((target) => target.agentId === "agent-216")).toBe(
            true,
          );
          await fs.mkdir(path.join(stateDir, ".trash"), { recursive: true });
          await fs.rename(path.join(stateDir, "agents", "agent-216"), path.join(stateDir, ".trash", "agent-216"));
          expect(resolveAllAgentSessionStoreTargetsSync(cfg).some((target) => target.agentId === "agent-216")).toBe(
            false,
          );
        } finally {
          await whenOwnerDisplaySecretPersisted();
          setSessionsDbPathForTests(null);
          clearConfigCache();
          clearSessionStoreTargetsCache();
          resetSubagentRegistryForTests({ persist: false });
        }
      });
    });
  },
);
