import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "../agents/agent-harness/store.js";
import { updateHarnessAgent } from "../agents/agent-harness/update.js";
import { setLockServiceDepsForTests } from "../locks/service-state.js";
import { claimLock, lockStatus } from "../locks/service.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import {
  acquireHarnessSeatForProcess,
  claimHarnessSeatForStart,
  resetHarnessSeatRegistryForTests,
} from "./harness-seat.js";

const AGENT_A = "agy-seat-change-a";
const AGENT_B = "agy-seat-change-b";
const RESOURCE = "machine:pc-seat-change";

const sessionKey = (agentId: string, n: number) =>
  `agent:${agentId}:acp:${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;

let dir = "";
let prevStateDir: string | undefined;
let controllers: AbortController[] = [];

function trackedSignal(): AbortSignal {
  const controller = new AbortController();
  controllers.push(controller);
  return controller.signal;
}

async function expectPromotedPromptly(promises: readonly Promise<unknown>[], timeoutMs = 500): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(promises),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          for (const controller of controllers) {
            controller.abort();
          }
          reject(new Error(`queued harness seat was not promoted within ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-harness-seat-change-"));
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = dir;
  controllers = [];
  closePlayerOneDb();
  resetHarnessSeatRegistryForTests();
  setLockServiceDepsForTests({
    deliver: async () => ({ deliveryId: "d-1", status: "queued" }),
  });
});

afterEach(() => {
  for (const controller of controllers) {
    controller.abort();
  }
  controllers = [];
  vi.useRealTimers();
  resetHarnessSeatRegistryForTests();
  setLockServiceDepsForTests(null);
  closePlayerOneDb();
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("harness seat count changes reach running and queued jobs immediately", () => {
  it("promotes queued jobs immediately when an agent's seat count is raised", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_A, "antigravity"),
      seat: { resource: RESOURCE, seats: 2, onFull: "queue" },
    });

    await acquireHarnessSeatForProcess({ sessionKey: sessionKey(AGENT_A, 1) });
    await acquireHarnessSeatForProcess({ sessionKey: sessionKey(AGENT_A, 2) });

    let queued3 = false;
    let queued4 = false;
    let granted3 = false;
    let granted4 = false;

    const wait3 = acquireHarnessSeatForProcess({
      sessionKey: sessionKey(AGENT_A, 3),
      signal: trackedSignal(),
      onWaiting: () => {
        queued3 = true;
      },
      onGranted: () => {
        granted3 = true;
      },
    });
    const wait4 = acquireHarnessSeatForProcess({
      sessionKey: sessionKey(AGENT_A, 4),
      signal: trackedSignal(),
      onWaiting: () => {
        queued4 = true;
      },
      onGranted: () => {
        granted4 = true;
      },
    });

    await vi.waitFor(() => {
      expect(queued3).toBe(true);
      expect(queued4).toBe(true);
    });
    expect(granted3).toBe(false);
    expect(granted4).toBe(false);

    // Raising the agent's seats from 2 to 4 updates held and waiting claims and promotes both immediately.
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_A, "antigravity"),
      seat: { resource: RESOURCE, seats: 4, onFull: "queue" },
    });

    await expectPromotedPromptly([wait3, wait4]);
    expect(granted3).toBe(true);
    expect(granted4).toBe(true);

    const board = await lockStatus(RESOURCE);
    expect(board).toHaveLength(4);
    expect(board.every((entry) => entry.state === "held" && entry.seats === 4)).toBe(true);
  });

  it("promotes queued jobs through updateHarnessAgent (agent.harness.set / harness_agent_update path)", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_A, "antigravity"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });

    await acquireHarnessSeatForProcess({ sessionKey: sessionKey(AGENT_A, 1) });
    let queued = false;
    const wait2 = acquireHarnessSeatForProcess({
      sessionKey: sessionKey(AGENT_A, 2),
      signal: trackedSignal(),
      onWaiting: () => {
        queued = true;
      },
    });
    await vi.waitFor(() => expect(queued).toBe(true));

    const updated = await updateHarnessAgent(
      {
        agentId: AGENT_A,
        patch: { seat: { resource: RESOURCE, seats: 3, onFull: "queue" } },
        editor: { kind: "operator" },
      },
      {
        drives: () => true,
        mayStartHarness: async () => true,
        isSessionSandboxed: () => false,
        config: () => ({}),
        readMachine: () => undefined,
        getHarness: getAgentHarness,
        setHarness: setAgentHarness,
        announce: () => {},
        endSessions: async () => 0,
      },
    );
    expect(updated.ok).toBe(true);

    await expectPromotedPromptly([wait2]);
    const board = await lockStatus(RESOURCE);
    expect(board.map((entry) => [entry.sessionKey, entry.state, entry.seats])).toEqual([
      [sessionKey(AGENT_A, 1), "held", 3],
      [sessionKey(AGENT_A, 2), "held", 3],
    ]);
  });

  it("promotes queued jobs across two agents sharing a resource once both agents are raised", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_A, "antigravity"),
      seat: { resource: RESOURCE, seats: 2, onFull: "queue" },
    });
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_B, "antigravity"),
      seat: { resource: RESOURCE, seats: 2, onFull: "queue" },
    });

    await acquireHarnessSeatForProcess({ sessionKey: sessionKey(AGENT_A, 1) });
    await acquireHarnessSeatForProcess({ sessionKey: sessionKey(AGENT_B, 1) });

    let queuedA2 = false;
    let queuedB2 = false;
    let grantedA2 = false;
    let grantedB2 = false;
    const waitA2 = acquireHarnessSeatForProcess({
      sessionKey: sessionKey(AGENT_A, 2),
      signal: trackedSignal(),
      onWaiting: () => {
        queuedA2 = true;
      },
      onGranted: () => {
        grantedA2 = true;
      },
    });
    const waitB2 = acquireHarnessSeatForProcess({
      sessionKey: sessionKey(AGENT_B, 2),
      signal: trackedSignal(),
      onWaiting: () => {
        queuedB2 = true;
      },
      onGranted: () => {
        grantedB2 = true;
      },
    });

    await vi.waitFor(() => {
      expect(queuedA2).toBe(true);
      expect(queuedB2).toBe(true);
    });

    // Raising only AGENT_A updates its claims to 4 while AGENT_B's tighter 2 still caps admission.
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_A, "antigravity"),
      seat: { resource: RESOURCE, seats: 4, onFull: "queue" },
    });
    const midBoard = await lockStatus(RESOURCE);
    expect(midBoard.find((entry) => entry.sessionKey === sessionKey(AGENT_A, 1))?.seats).toBe(4);
    expect(midBoard.find((entry) => entry.sessionKey === sessionKey(AGENT_A, 2))?.seats).toBe(4);
    expect(grantedA2).toBe(false);
    expect(grantedB2).toBe(false);

    // Raising AGENT_B to 4 now lifts the shared ceiling and promotes both waiters immediately.
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_B, "antigravity"),
      seat: { resource: RESOURCE, seats: 4, onFull: "queue" },
    });

    await expectPromotedPromptly([waitA2, waitB2]);
    expect(grantedA2).toBe(true);
    expect(grantedB2).toBe(true);
    expect((await lockStatus(RESOURCE)).every((entry) => entry.state === "held" && entry.seats === 4)).toBe(true);
  });

  it("applies lowered and cleared seat limits to active claims right away", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_A, "antigravity"),
      seat: { resource: RESOURCE, seats: 4, onFull: "refuse" },
    });
    await acquireHarnessSeatForProcess({ sessionKey: sessionKey(AGENT_A, 1) });
    await acquireHarnessSeatForProcess({ sessionKey: sessionKey(AGENT_A, 2) });

    // Lowering from 4 to 2 keeps the two running jobs held and immediately blocks a third.
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_A, "antigravity"),
      seat: { resource: RESOURCE, seats: 2, onFull: "refuse" },
    });
    expect((await lockStatus(RESOURCE)).every((entry) => entry.state === "held" && entry.seats === 2)).toBe(true);
    expect((await claimHarnessSeatForStart({ sessionKey: sessionKey(AGENT_A, 3) })).status).toBe("busy");

    // Switching to queue and clearing the seat limit unblocks a waiting session immediately.
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_A, "antigravity"),
      seat: { resource: RESOURCE, seats: 2, onFull: "queue" },
    });
    let queued3 = false;
    const wait3 = acquireHarnessSeatForProcess({
      sessionKey: sessionKey(AGENT_A, 3),
      signal: trackedSignal(),
      onWaiting: () => {
        queued3 = true;
      },
    });
    await vi.waitFor(() => expect(queued3).toBe(true));

    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_A, "antigravity"),
      seat: null,
    });
    await expectPromotedPromptly([wait3]);
    const afterClear = await lockStatus(RESOURCE);
    expect(afterClear).toHaveLength(3);
    expect(afterClear.every((entry) => entry.state === "held" && entry.seats === undefined)).toBe(true);
  });

  it("leaves the limit on a shared lock a harness session took itself", async () => {
    await setAgentHarness(defaultAgentHarnessRow(AGENT_B, "antigravity"));
    await claimLock(
      { sessionKey: sessionKey(AGENT_B, 1), agentId: AGENT_B },
      {
        resource: RESOURCE,
        kind: "shared",
        seats: 2,
        reason: "one test file",
        ttlMs: 60 * 60_000,
        waitMs: 60 * 60_000,
        wakeMode: "wake",
      },
      { queue: false },
    );
    const ownLimit = async () =>
      (await lockStatus(RESOURCE)).find((entry) => entry.sessionKey === sessionKey(AGENT_B, 1))?.seats;

    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_A, "antigravity"),
      seat: { resource: RESOURCE, seats: 4, onFull: "refuse" },
    });
    expect((await claimHarnessSeatForStart({ sessionKey: sessionKey(AGENT_A, 1) })).status).toBe("held");
    expect(await ownLimit()).toBe(2);
    expect((await claimHarnessSeatForStart({ sessionKey: sessionKey(AGENT_A, 2) })).status).toBe("busy");
    expect(await ownLimit()).toBe(2);
  });

  it("reconciles out-of-band seat_json updates on the waiter poll without waiting for renewals", async () => {
    vi.useFakeTimers();
    await setAgentHarness({
      ...defaultAgentHarnessRow(AGENT_A, "antigravity"),
      seat: { resource: RESOURCE, seats: 1, onFull: "queue" },
    });

    await acquireHarnessSeatForProcess({ sessionKey: sessionKey(AGENT_A, 1) });
    let queued = false;
    let granted = false;
    const wait2 = acquireHarnessSeatForProcess({
      sessionKey: sessionKey(AGENT_A, 2),
      signal: trackedSignal(),
      onWaiting: () => {
        queued = true;
      },
      onGranted: () => {
        granted = true;
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(queued).toBe(true);

    // Simulate an out-of-band DB update that bypassed setAgentHarness.
    getPlayerOneDb()
      .prepare("UPDATE agent_harness SET seat_json = ? WHERE agent_id = ?")
      .run(JSON.stringify({ resource: RESOURCE, seats: 2, onFull: "queue" }), AGENT_A);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(granted).toBe(true);
    await wait2;

    const board = await lockStatus(RESOURCE);
    expect(board.every((entry) => entry.state === "held" && entry.seats === 2)).toBe(true);
  });
});
