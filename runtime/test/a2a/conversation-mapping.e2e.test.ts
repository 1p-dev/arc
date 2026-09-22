import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { a2aContextKey, a2aTaskKey } from "../../src/a2a/conversation/correlation.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../../src/a2a/conversation/return-route.js";
import { findA2aContext, openA2aContext } from "../../src/a2a/store/contexts.js";
import { findA2aTask, recordA2aTaskState } from "../../src/a2a/store/tasks.js";
import { closeEasyDb, setEasyDbPathForTests } from "../../src/easy-db/database.js";
import { EASY_DB_SCHEMA_VERSION } from "../../src/easy-db/schema.js";
import { requireNodeSqlite } from "../../src/memory/sqlite.js";
import { type EasyInstance, startEasyInstancePair } from "./easy-instance.js";

/**
 * The conversation mapping survives a restart of either instance.
 *
 * WHY THIS COSTS A FULL BOOT. The unit suite closes and reopens the database and
 * proves the rows come back; what it cannot prove is that a REAL boot runs the
 * migration that creates them. A minimal instance is no help either: it carries
 * the runner's test markers, so `sessionsDbPath()` answers `":memory:"` and the
 * state dir has no durable store at all ({07}, `test/a2a/README.md`). `full` is
 * the only mode where `<stateDir>/easy.db` is a file on disk.
 *
 * WHAT IT PROVES, precisely. That a real boot migrates `easy.db` to the version
 * carrying `a2a_contexts` and `a2a_tasks`; that a conversation and a task written
 * through the real store modules into that file are still there after the
 * gateway has stopped and come back; and that the two instances' mappings stay
 * separate although both deliberately use the SAME grant, context and task ids.
 *
 * WHAT IT DOES NOT PROVE. No message crosses between the two instances here:
 * there is no transport until chunk B. This is the durability half.
 */

const SHARED_GRANT = "shared-grant-id";
const SHARED_CONTEXT = "shared-context-id";
const SHARED_TASK = "shared-task-id";

let alpha: EasyInstance;
let beta: EasyInstance;
let stopPair: () => Promise<void>;

function easyDbPath(instance: EasyInstance): string {
  return path.join(instance.stateDir, "easy.db");
}

/**
 * Read one value straight out of the file, without opening the shared handle.
 *
 * `getEasyDb()` migrates on open, so asking it for the schema version would
 * answer with the migration this test process just ran. A raw connection reports
 * what the BOOT left behind, which is the thing being checked.
 */
function readSchemaVersionFromDisk(file: string): string | undefined {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM easy_meta WHERE key = 'schema_version'").get() as
      | { value?: unknown }
      | undefined;
    return typeof row?.value === "string" ? row.value : undefined;
  } finally {
    db.close();
  }
}

/** Point the process-wide singleton at one instance's file, and write through the real store. */
async function writeMapping(instance: EasyInstance, localAgentId: string): Promise<void> {
  closeEasyDb();
  setEasyDbPathForTests(easyDbPath(instance));
  await openA2aContext({
    grantId: SHARED_GRANT,
    role: instance === alpha ? "client" : "server",
    peerContextId: SHARED_CONTEXT,
    localSessionKey: `agent:${localAgentId}:main`,
    localAgentId,
    localProjectId: `${instance.name}-project`,
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  await recordA2aTaskState({
    contextKey: a2aContextKey(SHARED_GRANT, SHARED_CONTEXT),
    grantId: SHARED_GRANT,
    peerTaskId: SHARED_TASK,
    state: "input-required",
    seq: 3,
  });
  closeEasyDb();
  setEasyDbPathForTests(null);
}

function readMapping(instance: EasyInstance) {
  closeEasyDb();
  setEasyDbPathForTests(easyDbPath(instance));
  const context = findA2aContext({ grantId: SHARED_GRANT, peerContextId: SHARED_CONTEXT });
  const task = findA2aTask({ grantId: SHARED_GRANT, peerTaskId: SHARED_TASK });
  closeEasyDb();
  setEasyDbPathForTests(null);
  return { context, task };
}

beforeAll(async () => {
  const pair = await startEasyInstancePair({ boot: "full" });
  alpha = pair.alpha;
  beta = pair.beta;
  stopPair = pair.stop;
}, 600_000);

afterAll(async () => {
  closeEasyDb();
  setEasyDbPathForTests(null);
  await stopPair?.();
}, 120_000);

describe("the conversation mapping across a restart", () => {
  it("is migrated by a real boot and outlives both instances", async () => {
    // The boot, not this process, put the tables there. Read from the chain
    // rather than restated: a literal here goes stale on the next migration and
    // then reads as a regression in whatever else that commit touched, which is
    // what it did for three schema bumps after this test was written.
    expect(readSchemaVersionFromDisk(easyDbPath(alpha))).toBe(String(EASY_DB_SCHEMA_VERSION));
    expect(readSchemaVersionFromDisk(easyDbPath(beta))).toBe(String(EASY_DB_SCHEMA_VERSION));

    await writeMapping(alpha, "alpha-agent");
    await writeMapping(beta, "beta-agent");

    await alpha.restart();
    await beta.restart();

    const fromAlpha = readMapping(alpha);
    const fromBeta = readMapping(beta);

    expect(fromAlpha.context?.localSessionKey).toBe("agent:alpha-agent:main");
    expect(fromAlpha.context?.role).toBe("client");
    expect(fromAlpha.context?.localProjectId).toBe("alpha-project");
    expect(fromAlpha.task?.state).toBe("input-required");
    expect(fromAlpha.task?.lastSeq).toBe(3);
    expect(fromAlpha.task?.taskKey).toBe(a2aTaskKey(SHARED_GRANT, SHARED_TASK));

    // Same grant id, same context id, same task id, and still two mappings that
    // know nothing of each other -- because each instance carries its own.
    expect(fromBeta.context?.localSessionKey).toBe("agent:beta-agent:main");
    expect(fromBeta.context?.role).toBe("server");
    expect(fromBeta.context?.localProjectId).toBe("beta-project");
  }, 300_000);
});
