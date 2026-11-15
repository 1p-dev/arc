import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "../../config/sessions.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import type { TeamChatRecord } from "../../sessions/team-chat.js";
import { teamChatReplyTool } from "../team-chat/reply-tool.js";
import { createSessionInputQueueStore } from "./store.js";

/**
 * A teammate's message that wakes a session finds it holding the tool the
 * reply route names, because the delivery service gives it one before its run
 * reads the row (`giveTeamChatReplyTool`). Roll 13 (2026-11-11): a manager
 * placed by Teams was told `teammate(action="send", ...)` while it held
 * nothing, loaded `teammate_send` by itself and was refused with
 * `invalid_argument`.
 */

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn((sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }, { id: "general" }] } },
    entry: { sessionId: "session-1" },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  })),
  readPolicy: vi.fn(() => null),
  readAllowlist: vi.fn(() => new Set(["teammate", "teammate_send"])),
}));

vi.mock("../../gateway/session-utils.js", () => ({ loadSessionEntry: mocks.loadSessionEntry }));
vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: vi.fn(() => false),
  steerIntoActiveRun: vi.fn(() => false),
}));
vi.mock("../tools/policy/allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/policy/allowlist.js")>()),
  readAgentToolPolicySync: mocks.readPolicy,
  readAgentToolAllowlistSync: mocks.readAllowlist,
}));

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

type Row = { role?: string; spawnedBy?: string; loadedTools?: string[] };

const databases: Array<{ close(): void }> = [];
const MANAGER_KEY = "agent:general:subagent:placed-manager";
const WORKER_KEY = "agent:general:subagent:placed-worker";
let rows: Record<string, Row>;

const recordFor = (toSessionKey: string, extra: Partial<TeamChatRecord> = {}): TeamChatRecord => ({
  threadId: "thread-1",
  fromAgentId: "main",
  fromSessionKey: "agent:main:main",
  toAgentId: "general",
  toSessionKey,
  deliveryMode: "wake",
  direction: "incoming",
  ...extra,
});

/** Deliver one teammate message and run its turn; says what the session held when its run began. */
async function deliverAndRun(record: TeamChatRecord): Promise<{ heldAtRun: string[] | undefined; runs: number }> {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  databases.push(db);
  migratePlayerOneDb(db);
  let heldAtRun: string[] | undefined;
  const run = vi.fn(async (_params: SubagentRunParams) => {
    heldAtRun = [...(rows[record.toSessionKey ?? ""]?.loadedTools ?? [])];
    return { runId: "run-1" };
  });
  const service = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(db),
    logger: { warn: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: (params) => run(params),
  });
  await service.deliver({
    sessionKey: record.toSessionKey ?? "",
    idempotencyKey: `reply-${Math.random().toString(36).slice(2)}`,
    steerMode: "defer",
    input: {
      kind: "user",
      text: "Find three sources.",
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: record.fromSessionKey,
        sourceTool: "teammate",
      },
      teamChat: { record },
    },
  });
  service.start();
  await service.drainNow();
  await service.waitForIdle();
  service.stop();
  return { heldAtRun, runs: run.mock.calls.length };
}

beforeEach(() => {
  rows = {
    [MANAGER_KEY]: { role: "manager", spawnedBy: "agent:main:main" },
    [WORKER_KEY]: { role: "worker", spawnedBy: "agent:main:main" },
  };
  vi.spyOn(SessionStore, "get").mockImplementation(((_path: string, key: string) => rows[key]) as never);
  vi.spyOn(SessionStore, "update").mockImplementation((async (
    _path: string,
    key: string,
    updater: (existing: Row) => Promise<Partial<Row> | null>,
  ) => {
    const row = rows[key];
    const patch = row ? await updater(row) : null;
    if (row && patch) {
      Object.assign(row, patch);
    }
    return row;
  }) as never);
});

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
  vi.restoreAllMocks();
});

describe("a woken teammate holds the tool its reply route names", () => {
  it("a placed manager holds teammate when its run begins, and the route names that one", async () => {
    const record = recordFor(MANAGER_KEY);
    const { heldAtRun, runs } = await deliverAndRun(record);
    expect(runs).toBe(1);
    expect(heldAtRun).toEqual(["teammate"]);
    expect(teamChatReplyTool(record)).toBe("teammate");
  });

  it("a worker holds teammate_send when its run begins, and the route names that one", async () => {
    const record = recordFor(WORKER_KEY);
    const { heldAtRun } = await deliverAndRun(record);
    expect(heldAtRun).toEqual(["teammate_send"]);
    expect(teamChatReplyTool(record)).toBe("teammate_send");
  });

  it("a manager that loaded teammate_send keeps it, and no teammate is loaded beside it", async () => {
    rows[MANAGER_KEY] = { ...rows[MANAGER_KEY], loadedTools: ["teammate_send"] };
    const record = recordFor(MANAGER_KEY);
    const { heldAtRun } = await deliverAndRun(record);
    expect(heldAtRun).toEqual(["teammate_send"]);
    expect(teamChatReplyTool(record)).toBe("teammate_send");
  });

  it("loads nothing for a job task's delivery, whose route is the task tools", async () => {
    const { heldAtRun, runs } = await deliverAndRun(recordFor(WORKER_KEY, { jobId: "job-1", taskId: "task-1" }));
    expect(runs).toBe(1);
    expect(heldAtRun).toEqual([]);
  });

  it("loads nothing for ordinary input that is no teammate's message", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const run = vi.fn(async (_params: SubagentRunParams) => ({ runId: "run-2" }));
    const service = createGatewaySessionInputDeliveryService({
      store: createSessionInputQueueStore(db),
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: (params) => run(params),
    });
    await service.deliver({
      sessionKey: WORKER_KEY,
      idempotencyKey: "operator-1",
      steerMode: "defer",
      input: { kind: "user", text: "Hello" },
    });
    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();
    expect(run).toHaveBeenCalledOnce();
    expect(rows[WORKER_KEY]?.loadedTools).toBeUndefined();
  });
});
