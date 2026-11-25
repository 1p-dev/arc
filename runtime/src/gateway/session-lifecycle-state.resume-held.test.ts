import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HaltedInput } from "../agents/halted-inputs.js";
import { setResumedInputDelivery } from "../agents/session-input/resumed-inputs.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";

/**
 * A-1125-49 (25 Nov 2026), the Arc lead's check: a message held while a session was halted "must still be there for
 * its lead or the operator to see when they resume it". Whichever way the halt is lifted (the lead's message starting
 * its turn, or the operator's at `chat.send`'s door), what others wrote after the halt is queued for it again, behind
 * what resumed it; what the halt itself dropped from before it is not. On a session store on disk, with an acp row.
 */

vi.mock("../arc-live/session-announce.js", () => ({ announceSessionRun: () => {} }));
vi.mock("../journal/lifecycle-events.js", () => ({
  lifecycleEndOf: () => null,
  writeLifecycleTaskEvent: async () => {},
}));

const { drainResumedInputs, liftSessionHalt, persistGatewaySessionLifecycleEvent } = await import(
  "./session-lifecycle-state.js"
);
const { loadSessionEntry } = await import("./session-utils.js");

const LEAD = "agent:main:subagent:arc-lead";
const OPS = "agent:main:subagent:ops-lead";
const HALTED = "agent:gemini:acp:6f1c2d3e-0000-4000-8000-000000000002";

let tempRoot = "";
let previousStateDir: string | undefined;
let delivered: DeliverSessionInputParams[] = [];
let unset: (() => void) | undefined;

const afterHalt: HaltedInput = {
  idempotencyKey: "ops-1",
  queuedAt: 9_000,
  from: OPS,
  preview: "Is the build green?",
  input: {
    text: "Is the build green?",
    inputProvenance: { kind: "inter_session", sourceSessionKey: OPS, sourceTool: "teammate" },
  },
  afterHalt: true,
};
const droppedByTheHalt: HaltedInput = {
  idempotencyKey: "before-1",
  queuedAt: 1_000,
  from: "operator",
  preview: "Old instruction",
  input: { text: "Old instruction" },
};
const pastTheCap: HaltedInput = { idempotencyKey: "ops-2", queuedAt: 9_500, from: OPS, preview: "x", afterHalt: true };

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "resume-held-")));
  const stateDir = path.join(tempRoot, "state");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  clearConfigCache();
  await writeConfigFile({
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }, { id: "gemini" }] },
  } as PlayerOneConfig);
  clearConfigCache();
  for (const [agentId, rows] of Object.entries({
    main: { [LEAD]: { sessionId: "s-lead", updatedAt: 1 }, [OPS]: { sessionId: "s-ops", updatedAt: 1 } },
    gemini: {
      [HALTED]: {
        sessionId: "s-halted",
        updatedAt: 1,
        spawnedBy: LEAD,
        haltedAt: 5_000,
        haltedBy: LEAD,
        haltedInputs: [droppedByTheHalt, afterHalt, pastTheCap],
      } satisfies Partial<SessionEntry>,
    },
  })) {
    const dir = path.join(stateDir, "agents", agentId, "sessions");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(rows));
  }
  delivered = [];
  unset = setResumedInputDelivery(async (params) => {
    delivered.push(params);
    return { deliveryId: `d-${delivered.length}`, status: "queued" };
  });
});

afterEach(() => {
  unset?.();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

const expectOnlyTheHeldMessageQueued = () => {
  expect(delivered).toEqual([
    {
      sessionKey: HALTED,
      idempotencyKey: `resumed:${HALTED}:ops-1`,
      input: {
        kind: "user",
        text: "Is the build green?",
        inputProvenance: { kind: "inter_session", sourceSessionKey: OPS, sourceTool: "teammate" },
      },
      steerMode: "defer",
    },
  ]);
  expect(loadSessionEntry(HALTED).entry).not.toHaveProperty("haltedAt");
  expect(loadSessionEntry(HALTED).entry?.haltedInputs).toBeUndefined();
};

describe("a halted session's held messages when it is resumed", () => {
  it("are queued for it when its lead's message starts its turn", async () => {
    await persistGatewaySessionLifecycleEvent({
      sessionKey: HALTED,
      event: { ts: 10_000, data: { phase: "start", startedAt: 10_000 } },
      turnFrom: LEAD,
    });
    expectOnlyTheHeldMessageQueued();
  });

  it("are queued for it when the operator's message lifts the halt", async () => {
    expect(await liftSessionHalt({ sessionKey: HALTED, from: { operator: true } })).toBe(true);
    expectOnlyTheHeldMessageQueued();
  });

  // 5d06abdb's P2: between the lift and their queuing they were in memory only, so a restart there lost them.
  it("stay on the row after the lift until the queue has taken them, so a restart loses none", async () => {
    // No queue door yet, as before the gateway's queue starts, or after a restart cut the lift's delivery short.
    unset?.();
    expect(await liftSessionHalt({ sessionKey: HALTED, from: { operator: true } })).toBe(true);
    expect(delivered).toEqual([]);
    const row = loadSessionEntry(HALTED).entry;
    expect(row).not.toHaveProperty("haltedAt");
    // Only the one held after the halt: the halt's own drop, and the one past the cap, go with the halt.
    expect(row?.haltedInputs?.map((item) => item.idempotencyKey)).toEqual(["ops-1"]);

    // The next process: the session's next run start, whoever started it, delivers what was left.
    unset = setResumedInputDelivery(async (params) => {
      delivered.push(params);
      return { deliveryId: `d-${delivered.length}`, status: "queued" };
    });
    await persistGatewaySessionLifecycleEvent({
      sessionKey: HALTED,
      event: { ts: 20_000, data: { phase: "start", startedAt: 20_000 } },
      turnFrom: OPS,
    });
    expectOnlyTheHeldMessageQueued();
  });

  it("stay on the row for the next try when the queue does not take one", async () => {
    unset?.();
    unset = setResumedInputDelivery(async () => {
      throw new Error("queue busy");
    });
    await liftSessionHalt({ sessionKey: HALTED, from: { operator: true } });
    expect(loadSessionEntry(HALTED).entry?.haltedInputs?.map((item) => item.idempotencyKey)).toEqual(["ops-1"]);
  });

  it("are not drained from a session halted again", async () => {
    await drainResumedInputs(HALTED);
    expect(delivered).toEqual([]);
  });

  it("stay held while someone who cannot resume it starts a turn, and nothing is queued", async () => {
    await persistGatewaySessionLifecycleEvent({
      sessionKey: HALTED,
      event: { ts: 10_000, data: { phase: "start", startedAt: 10_000 } },
      turnFrom: OPS,
    });
    expect(delivered).toEqual([]);
    expect(loadSessionEntry(HALTED).entry?.haltedInputs).toHaveLength(3);
  });
});
