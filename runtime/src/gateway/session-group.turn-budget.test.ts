import path from "node:path";
import { expect, test } from "vitest";
import { clearConfigCache, writeConfigFile } from "../config/config.js";
import { saveSessionStore, type SessionEntry } from "../config/sessions.js";
import { setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { loadSessionGroupCooperatively } from "./session-utils.js";

/**
 * A session group walk gives the event loop a turn on time, not once per
 * member. Yielding per member made the walk cost one event-loop iteration per
 * member, so on a busy loop a large group passed the 10 s deadline although
 * each lookup was cheap: a 356-member group at about 30 ms per iteration on a
 * starved tenant (2026-10-12), and arc trees on a loaded mai (2026-11-20).
 */

const MEMBERS = 300;
const HOLD_PER_TURN_MS = 30;

/** Busy-waits for `ms` on every event-loop turn until stopped, as a loaded gateway does. */
function holdEveryLoopTurn(ms: number): () => void {
  let stopped = false;
  const hold = () => {
    if (stopped) {
      return;
    }
    const until = performance.now() + ms;
    while (performance.now() < until) {
      // Hold the loop, as a gateway with other synchronous work does.
    }
    setImmediate(hold);
  };
  setImmediate(hold);
  return () => {
    stopped = true;
  };
}

test("a session group walk yields on time, not once per member, so a busy loop cannot time it out", async () => {
  clearConfigCache();
  await withStateDirEnv("session-group-turn-budget-", async ({ stateDir }) => {
    const storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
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

      const rootKey = "agent:main:budget-root";
      const store: Record<string, SessionEntry> = {
        [rootKey]: { sessionId: "budget-root-session", updatedAt: MEMBERS },
      };
      for (let index = 1; index < MEMBERS; index += 1) {
        store[`agent:main:budget-child-${index}`] = {
          sessionId: `budget-child-session-${index}`,
          updatedAt: index,
          parentSessionKey: rootKey,
        };
      }
      await saveSessionStore(storePath, store);

      // Once per member, this walk would take MEMBERS x HOLD_PER_TURN_MS (9 s),
      // three times the deadline.
      const stop = holdEveryLoopTurn(HOLD_PER_TURN_MS);
      try {
        const group = await loadSessionGroupCooperatively(rootKey, { timeoutMs: 3_000 });
        expect(group?.members).toHaveLength(MEMBERS);
      } finally {
        stop();
      }
    } finally {
      setSessionsDbPathForTests(null);
      clearConfigCache();
    }
  });
});
