import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "../../config/sessions.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { createSessionInputQueueStore } from "./store.js";
import type { DeliverSessionInputParams } from "./types.js";

/**
 * The delivery service hands a queued turn the lane `turn-lane.ts` picks.
 * Protocol test 3 (mai, 2026-11-16): team workers' turns carried no lane, held
 * every slot of the four-wide `main` lane, and a message to their manager
 * waited 82 s behind them.
 */

type Row = {
  role?: string;
  spawnedBy?: string;
  childSessionKeys?: string[];
  loadedTools?: string[];
};

const mocks = vi.hoisted(() => ({
  rows: {} as Record<string, Row>,
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }, { id: "general" }] } },
    entry: { sessionId: `session-${sessionKey}`, ...mocks.rows[sessionKey] },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  }),
}));
vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: vi.fn(() => false),
  steerIntoActiveRun: vi.fn(() => false),
}));
vi.mock("../tools/policy/allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/policy/allowlist.js")>()),
  readAgentToolPolicySync: vi.fn(() => null),
  readAgentToolAllowlistSync: vi.fn(() => new Set(["teammate", "teammate_send"])),
}));

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

const TOP = "agent:main:main";
const MANAGER = "agent:general:subagent:a2a-manager";
const WORKER = "agent:general:subagent:a2a-writer";
const LEADING_WORKER = "agent:general:subagent:a2a-lead-writer";

const databases: Array<{ close(): void }> = [];

/** Deliver one input to a session and run its turn; the lane its run was given. */
async function laneOfTurn(sessionKey: string, input: DeliverSessionInputParams["input"]): Promise<string | undefined> {
  const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  databases.push(db);
  migratePlayerOneDb(db);
  const run = vi.fn(async (_params: SubagentRunParams) => ({ runId: "run-1" }));
  const service = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(db),
    logger: { warn: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: (params) => run(params),
  });
  await service.deliver({
    sessionKey,
    idempotencyKey: `input-${Math.random().toString(36).slice(2)}`,
    steerMode: "defer",
    input,
  });
  service.start();
  await service.drainNow();
  await service.waitForIdle();
  service.stop();
  expect(run).toHaveBeenCalledOnce();
  return run.mock.calls[0]?.[0].lane;
}

/** A teammate's message from the manager, the shape `teammate` send delivers. */
function teammateMessage(toSessionKey: string): DeliverSessionInputParams["input"] {
  return {
    kind: "user",
    text: "Part 3 changed: trim yours to 270 words.",
    inputProvenance: { kind: "inter_session", sourceSessionKey: MANAGER, sourceTool: "teammate" },
    teamChat: {
      record: {
        threadId: "thread-1",
        fromAgentId: "general",
        fromSessionKey: MANAGER,
        toAgentId: toSessionKey.split(":")[1] ?? "general",
        toSessionKey,
        deliveryMode: "wake",
        direction: "incoming",
      },
    },
  };
}

beforeEach(() => {
  mocks.rows = {
    [TOP]: {},
    [MANAGER]: { role: "manager", spawnedBy: TOP, childSessionKeys: [WORKER] },
    [WORKER]: { role: "worker", spawnedBy: MANAGER },
    [LEADING_WORKER]: { role: "worker", spawnedBy: MANAGER, childSessionKeys: ["agent:general:subagent:a2a-h"] },
  };
  vi.spyOn(SessionStore, "get").mockImplementation(((_path: string, key: string) => mocks.rows[key]) as never);
  vi.spyOn(SessionStore, "update").mockImplementation((async (
    _path: string,
    key: string,
    updater: (existing: Row) => Promise<Partial<Row> | null>,
  ) => {
    const row = mocks.rows[key];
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

describe("the lane a queued turn is dispatched on", () => {
  it("runs a team worker's turn on the subagent lane", async () => {
    expect(await laneOfTurn(WORKER, teammateMessage(WORKER))).toBe("subagent");
  });

  it("keeps a manager's, a leading worker's and the top chat's turns on main", async () => {
    expect(await laneOfTurn(MANAGER, teammateMessage(MANAGER))).toBeUndefined();
    expect(await laneOfTurn(LEADING_WORKER, teammateMessage(LEADING_WORKER))).toBeUndefined();
    expect(await laneOfTurn(TOP, teammateMessage(TOP))).toBeUndefined();
  });

  it("keeps the operator's own message typed into a worker's chat on main", async () => {
    // The web chat's chat.appendMessage sends a person's words with no provenance.
    expect(await laneOfTurn(WORKER, { kind: "user", text: "Use the shorter title." })).toBeUndefined();
  });
});

describe("when a queued turn was queued", () => {
  it("hands its row's createdAt to the run as queuedAt, so a harness turn it starts cuts only an older one", async () => {
    const db = new (requireNodeSqlite().DatabaseSync)(":memory:");
    databases.push(db);
    migratePlayerOneDb(db);
    const store = createSessionInputQueueStore(db);
    const run = vi.fn(async (..._args: unknown[]) => ({ runId: "run-1" }));
    const service = createGatewaySessionInputDeliveryService({
      store,
      logger: { warn: vi.fn() },
      subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
      runFromStoredAuthority: (...args) => run(...args),
    });
    const before = Date.now();
    await service.deliver({
      sessionKey: TOP,
      idempotencyKey: "queued-at-1",
      steerMode: "defer",
      input: { kind: "user", text: "Use the shorter title." },
    });
    service.start();
    await service.drainNow();
    await service.waitForIdle();
    service.stop();

    expect(run).toHaveBeenCalledOnce();
    const queuedAt = run.mock.calls[0]?.[4];
    expect(queuedAt).toBeGreaterThanOrEqual(before);
    expect(queuedAt).toBeLessThanOrEqual(Date.now());
  });
});
