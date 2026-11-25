import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import { loadCronStore, saveCronStore } from "../cron/store.js";
import type { CronJob } from "../cron/types.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import { creatorOriginOfSessionRow } from "../sessions/session-origin.js";
import type { PlayerOneMigrationLogger } from "./types.js";

// Work an older build left waiting takes the origin of the session that
// created it, once: a timer the operator set keeps acting as the operator's
// turn, one a hook's turn set stays outside, and a job that wakes the main
// session hands its heartbeat that origin (`agents/turn-origin.ts`).

vi.mock("../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-origin.js")>()),
  readSessionOrigin: () => undefined,
  readSessionLastTurnOrigin: () => undefined,
}));
vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  // No job here records the scheduled jobs of the turn that created it.
  readJobScheduledJobsForSession: () => undefined,
}));

const { createMessageOriginStampsMigration, MESSAGE_ORIGIN_STAMPS_MIGRATION_ID } =
  await import("./2026-11-13-message-origin-stamps.js");
const { preparePlayerOneMigrations, runPlayerOneMigrations } = await import("./index.js");
const { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest, scheduledEventProvenance } =
  await import("../agents/turn-origin.js");
const { turnOriginIsOperator } = await import("../agents/pins/turn-origin-is-operator.js");
const { resolveOperatorDeviceDenial } = await import("../agents/tools/policy/operator-devices.js");

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const OPERATOR_CHAT = "agent:main:main";
const HOOK_CHAT = "agent:main:hook:ingress";
const LATER_HOOK_CHAT = "agent:main:hook:later";

/** What each creating session's row shows: the operator drove the first; the first hook chat records nothing. */
const ROWS: Record<string, Record<string, unknown>> = {
  // The operator's: its row records the operator's origin (owner authority alone, or an earlier turn, records none).
  [OPERATOR_CHAT]: { sessionId: "s-main", ownerAuthority: true, messageOrigin: "operator" },
  [HOOK_CHAT]: { sessionId: "s-hook" },
  [LATER_HOOK_CHAT]: { sessionId: "s-later", lastTurn: { sessionId: "s-later", turn: { messageOrigin: "hook" } } },
};

let stateDir = "";
let cronStorePath = "";
let lines: string[] = [];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };
const migration = () =>
  createMessageOriginStampsMigration({
    sourceOrigin: (sessionKey) => creatorOriginOfSessionRow(sessionKey, ROWS[sessionKey]),
    cronStorePath: () => cronStorePath,
  });

/** One boot: prepare, then run, as `gateway/server.impl.ts` does. */
async function boot() {
  const migrations = [migration()];
  return runPlayerOneMigrations({ migrations, log, prepared: await preparePlayerOneMigrations({ migrations, log }) });
}

function job(id: string, sessionKey: string, payload: CronJob["payload"]): CronJob {
  return {
    id,
    name: id,
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    sessionKey,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: payload.kind === "sessionInput" ? `session:${sessionKey}` : "main",
    wakeMode: "now",
    payload,
    state: {},
  } as CronJob;
}
const timer = (id: string, sessionKey: string) =>
  job(id, sessionKey, { kind: "sessionInput", systemMessage: "check", uiMessage: "Checking", maxRuns: 2 });

async function storedOrigin(id: string): Promise<string | undefined> {
  const store = await loadCronStore(cronStorePath);
  const payload = store.jobs.find((stored) => stored.id === id)?.payload as { origin?: string } | undefined;
  return payload?.origin;
}

/** The turn a callback or a woken heartbeat starts, as its run reads it. */
function scheduledTurn(provenance: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  const runId = `run-${Math.random().toString(16).slice(2)}`;
  holdRunTurnOrigin(
    runId,
    readTurnOrigin({
      sessionKey: OPERATOR_CHAT,
      inputProvenance: provenance,
      senderIsOwner: true,
      ownerAuthoritySource: "session-stamp",
      ...extra,
    } as never),
  );
  return runId;
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "message-origin-stamps-"));
  cronStorePath = path.join(stateDir, "cron", "jobs.json");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  resetRunTurnOriginsForTest();
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closePlayerOneDb();
  delete process.env.PLAYER_ONE_STATE_DIR;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("stamping the work an older build left waiting", () => {
  it("keeps a timer from the operator's chat acting as the operator's turn, with pins and devices", async () => {
    await saveCronStore(cronStorePath, { version: 1, jobs: [timer("from-operator", OPERATOR_CHAT)] });

    await boot();

    const origin = await storedOrigin("from-operator");
    expect(origin).toBe("operator");
    const callback = scheduledTurn(
      { kind: "internal_system", sourceTool: "timer-callback", origin },
      { inputSystemEntry: { type: "timer-callback" } },
    );
    expect(turnOriginIsOperator(callback)).toBe(true);
    // As the timer's callback asks it: its own session and run (one predicate for every device surface, #208).
    expect(resolveOperatorDeviceDenial({ sessionKey: OPERATOR_CHAT, runId: callback })).toBeUndefined();
  });

  it("leaves a timer from a hook's chat that records nothing outside", async () => {
    await saveCronStore(cronStorePath, { version: 1, jobs: [timer("from-hook", HOOK_CHAT)] });

    await boot();

    expect(await storedOrigin("from-hook")).toBeUndefined();
    const callback = scheduledTurn(
      { kind: "internal_system", sourceTool: "timer-callback" },
      {
        inputSystemEntry: { type: "timer-callback" },
      },
    );
    expect(turnOriginIsOperator(callback)).toBe(false);
  });

  // T-inside-rule, item 33: a chat's earlier turn names no maker for the work it creates, so a job set from a chat
  // whose row only remembers a hook's lastTurn is left unstamped. It runs as a scheduled job's own origin, outside, as
  // the hook's would have been; nothing becomes inside.
  it("leaves a job a hook's chat set to wake the main session unstamped, whose heartbeat then cannot reach pins", async () => {
    const wake = job("wake-hook", LATER_HOOK_CHAT, { kind: "systemEvent", text: "check the queue" });
    await saveCronStore(cronStorePath, { version: 1, jobs: [wake] });

    await boot();

    const origin = (await storedOrigin("wake-hook")) as "hook" | undefined;
    expect(origin).toBeUndefined();
    expect(
      turnOriginIsOperator(scheduledTurn({ ...scheduledEventProvenance([{ origin }]) }, { trigger: "heartbeat" })),
    ).toBe(false);
    // And one with no origin at all is outside too.
    expect(turnOriginIsOperator(scheduledTurn({ ...scheduledEventProvenance([{}]) }, { trigger: "heartbeat" }))).toBe(
      false,
    );
  });

  it("stamps a message queued from the operator's chat, and leaves one from a chat that shows nothing", async () => {
    const queue = createSessionInputQueueStore(getPlayerOneDb());
    const from = (sourceSessionKey: string) => ({
      kind: "inter_session" as const,
      sourceSessionKey,
      sourceTool: "teammate",
    });
    queue.enqueue({
      sessionKey: "agent:main:a",
      idempotencyKey: "q-1",
      input: { kind: "user", text: "done", inputProvenance: from(OPERATOR_CHAT) },
    });
    queue.enqueue({
      sessionKey: "agent:main:b",
      idempotencyKey: "q-2",
      input: { kind: "user", text: "done", inputProvenance: from(HOOK_CHAT) },
    });

    await boot();

    const origins = (
      getPlayerOneDb()
        .prepare("SELECT session_key, payload_json FROM session_input_queue ORDER BY session_key")
        .all() as Array<{
        session_key: string;
        payload_json: string;
      }>
    ).map(
      (row) =>
        (JSON.parse(row.payload_json) as { input: { inputProvenance?: { origin?: string } } }).input.inputProvenance
          ?.origin,
    );
    expect(origins).toEqual(["operator", undefined]);
  });

  it("runs once: the runner's marker keeps a second boot from stamping work created after it", async () => {
    await saveCronStore(cronStorePath, { version: 1, jobs: [timer("first", OPERATOR_CHAT)] });
    const first = await boot();
    expect(first.results).toEqual([expect.objectContaining({ id: MESSAGE_ORIGIN_STAMPS_MIGRATION_ID })]);
    const marker = getPlayerOneDb()
      .prepare("SELECT key FROM player_one_meta WHERE key LIKE ?")
      .get(`%${MESSAGE_ORIGIN_STAMPS_MIGRATION_ID}%`);
    expect(marker).toBeDefined();

    // A timer created after this release by a turn with no origin keeps none.
    const store = await loadCronStore(cronStorePath);
    await saveCronStore(cronStorePath, {
      version: 1,
      jobs: [...store.jobs, timer("later", OPERATOR_CHAT)],
    });
    const second = await boot();

    expect(second.results).toEqual([expect.objectContaining({ outcome: "already-marked" })]);
    expect(await storedOrigin("first")).toBe("operator");
    expect(await storedOrigin("later")).toBeUndefined();
  });

  it("is idempotent within a boot that runs it again before its marker: nothing stamped twice", async () => {
    await saveCronStore(cronStorePath, { version: 1, jobs: [timer("again", OPERATOR_CHAT)] });
    const step = migration();
    const prepare = step.prepare!;

    await prepare({ log });
    const once = await storedOrigin("again");
    await prepare({ log });

    expect(once).toBe("operator");
    expect(await storedOrigin("again")).toBe("operator");
  });
});
