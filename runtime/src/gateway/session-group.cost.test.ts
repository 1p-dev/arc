import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { addSubagentRunForTests, resetSubagentRegistryForTests } from "../agents/subagent-registry.js";
import type { SubagentRunRecord } from "../agents/subagent-registry.types.js";
import { clearConfigCache, writeConfigFile } from "../config/config.js";
import { saveSessionStore, type SessionEntry } from "../config/sessions.js";
import { setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { clearSessionStoreTargetsCache } from "../config/sessions/targets.js";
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
