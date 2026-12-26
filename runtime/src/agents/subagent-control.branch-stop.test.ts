import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { getSessionEntry } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createApiKey, listApiKeys, mintApiKeyId } from "../gateway/api-keys-store.js";
import { abortChatRunsForSessionKey, type ChatAbortControllerEntry } from "../gateway/chat-abort.js";
import { registerSessionStopper, type SessionStopper } from "../gateway/session-run-stop.js";
import { setLockServiceDepsForTests } from "../locks/service-state.js";
import { claimLock, releaseLock } from "../locks/service.js";
import { readLockClaim } from "../locks/validate.js";
import {
  acquireTurnSlot,
  configureTurnBudget,
  isSessionWaitingInTurnBudget,
  resetTurnBudgetForTests,
} from "../process/turn-budget.js";
import { insertSeatKeyRow, readSeatKeyRow } from "../seat-keys/store.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { readAbortReason } from "./abort-reason.js";
import {
  addSession,
  getFinishedSession,
  getSession,
  resetProcessRegistryForTests,
  type ProcessSession,
} from "./bash-process-registry.js";
import { createExecTool } from "./bash-tools.exec.js";
import { fencedSessions } from "./halt-fence.js";
import { handOverSessionTurn, markHandedOverTurnCut } from "./pi-embedded-runner/handed-over-turns.js";
import { noteRunQueued, resetQueuedRunsForTest } from "./pi-embedded-runner/queued-runs.js";
import { __testing as runsTesting, setActiveEmbeddedRun } from "./pi-embedded-runner/runs.js";
import { createGatewayPreHaltGuard } from "./session-input/pre-halt.js";
import type { DeliverSessionInputParams } from "./session-input/types.js";
import {
  buildSpawnedSessionRunView,
  killAllControlledSubagentRuns,
  killControlledSubagentRun,
  killSubagentRunAdmin,
  listControlledSubagentRunsAndSessions,
  resolveSubagentController,
  sessionRunViewForKey,
  stopSessionByKey,
} from "./subagent-control.js";
import {
  addSubagentRunForTests,
  getSubagentRunByChildSessionKey,
  markSubagentRunTerminated,
  resetSubagentRegistryForTests,
} from "./subagent-registry.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { planLabelTakeover } from "./team-chat/label-takeover.js";
import { createSubagentsTool } from "./tools/subagents-tool.js";
import { buildSubagentTreeView, renderSubagentTreeView } from "./tools/subagents-tree-view.js";

/**
 * Stopping a session stops everything below it, of every kind (arc). Before,
 * the cascade walked the subagent registry only, so a helper started through
 * the teammate tool, and a run that helper started, kept working after its
 * manager was stopped. A coding harness is stopped too: its running turn is
 * cut through the gateway's stopper, and it keeps its session. A real session
 * store and catalogue on disk; only the runs are stand-ins, so an abort can be
 * counted.
 *
 *   MAIN > MANAGER (registry) > WORKER (registry) > HELPER (teammate, no registry run)
 *                                                    > HELPER_RUN (registry, started by HELPER)
 *          MANAGER > HARNESS (ACP)
 *   OTHER_ROOT > OUTSIDER, which a stale catalogue row files under MANAGER
 */

// The config this file's store is read through. Mocked here, where it is
// hoisted above every import: a mock in a shared helper reaches only modules
// evaluated after the helper, and exec's imports load the session-lineage
// stamp first, which then kept the real config (re-check of the
// background-command halt).
const configState = vi.hoisted(() => ({ cfg: undefined as unknown }));

// Not about the exec memory guard: commands are admitted as on a host with
// memory to spare, so a loaded runner cannot refuse them (test/helpers/exec-admission.ts).
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => configState.cfg ?? { session: { mainKey: "main", scope: "per-sender" } },
}));

// What the halt asks to tell the stopped session's manager; the decision
// itself is session-end-notice.test.ts's.
const managerTold = vi.hoisted(() => ({
  calls: [] as Array<{ sessionKey: string; stopperKey?: string; stoppedAtMs: number }>,
}));

vi.mock("../gateway/session-end-notices.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/session-end-notices.js")>()),
  noticeHaltedSessionStopped: async (stopped: { sessionKey: string; stopperKey?: string; stoppedAtMs: number }) => {
    managerTold.calls.push(stopped);
  },
}));

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:manager";
const WORKER = "agent:main:subagent:worker";
const HELPER = "agent:writer:subagent:a2a-helper";
const HELPER_RUN = "agent:main:subagent:helper-run";
const HARNESS = "agent:codex:acp:harness";
const OTHER_ROOT = "agent:main:dashboard:other";
const OUTSIDER = "agent:main:subagent:outsider";

const STORE: Record<string, Partial<SessionEntry>> = {
  [MAIN]: {},
  [MANAGER]: { spawnedBy: MAIN },
  [WORKER]: { spawnedBy: MANAGER },
  [HELPER]: { spawnedBy: WORKER, parentSessionKey: WORKER },
  [HELPER_RUN]: { spawnedBy: HELPER },
  [HARNESS]: {
    spawnedBy: MANAGER,
    acp: { agent: "codex", mode: "persistent", state: "running" } as SessionEntry["acp"],
  },
  [OTHER_ROOT]: {},
  [OUTSIDER]: { spawnedBy: OTHER_ROOT },
};

const REGISTRY: Record<string, string> = {
  [MANAGER]: MAIN,
  [WORKER]: MANAGER,
  [HELPER_RUN]: HELPER,
  [OUTSIDER]: OTHER_ROOT,
};

/** Catalogue rows: key, lead, depth. OUTSIDER's is stale: it names MANAGER. */
const CATALOGUE: Array<[string, string | null, number]> = [
  [MAIN, null, 0],
  [MANAGER, MAIN, 1],
  [WORKER, MANAGER, 2],
  [HARNESS, MANAGER, 2],
  [OUTSIDER, MANAGER, 2],
  [HELPER, WORKER, 3],
  [HELPER_RUN, HELPER, 4],
];

let directory = "";
let cfg: PlayerOneConfig;
const aborts = new Map<string, number>();

function handleFor(key: string) {
  return {
    queueMessage: async () => {},
    steerCustom: (message: unknown) => message as object,
    steerMessage: (message: unknown) => message as object,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {
      aborts.set(key, (aborts.get(key) ?? 0) + 1);
    },
  } as Parameters<typeof setActiveEmbeddedRun>[1];
}

beforeEach(() => {
  aborts.clear();
  managerTold.calls.length = 0;
  resetSubagentRegistryForTests({ persist: false });
  runsTesting.resetActiveEmbeddedRuns();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-branch-stop-"));
  const storePath = path.join(directory, "sessions.json");
  const rows = Object.fromEntries(
    Object.entries(STORE).map(([key, fields]) => [key, { sessionId: `sid-${key}`, updatedAt: 1, ...fields }]),
  );
  fs.writeFileSync(storePath, JSON.stringify(rows, null, 2), "utf-8");
  cfg = { session: { mainKey: "main", scope: "per-sender", store: storePath } } as PlayerOneConfig;
  configState.cfg = cfg;
  setChatCatalogDbPathForTests(path.join(directory, "1p.db"));
  const insert = getChatCatalogDb().prepare(
    `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
     VALUES (?, ?, 'main', ?, ?, ?, 0, '2026-11-10', '2026-11-10')`,
  );
  for (const [key, lead, depth] of CATALOGUE) {
    insert.run(key, `sid-${key}`, lead, MAIN, depth);
  }
  for (const [child, controller] of Object.entries(REGISTRY)) {
    addSubagentRunForTests({
      runId: `run-${child}`,
      childSessionKey: child,
      controllerSessionKey: controller,
      requesterSessionKey: controller,
      requesterDisplayKey: controller,
      task: `work for ${child}`,
      cleanup: "keep",
      createdAt: 1,
      startedAt: 1,
    } as SubagentRunRecord);
  }
  // A coding harness's turn runs in the ACP manager, never as an embedded run.
  for (const key of Object.keys(STORE).filter((key) => key !== HARNESS)) {
    setActiveEmbeddedRun(`sid-${key}`, handleFor(key), key, "main");
  }
});

/** The gateway's stopper, with the coding-harness turns in `running` to cut; records each cut. */
function harnessStopper(running: string[] = [HARNESS]) {
  const live = new Set(running);
  const cut: string[] = [];
  const stopper: SessionStopper = {
    stopRuns: () => [],
    cancelHarnessTurn: (sessionKey) => {
      if (!live.delete(sessionKey)) {
        return false;
      }
      cut.push(sessionKey);
      return true;
    },
    quiet: async () => ({ wakes: [], queuedInputs: 0 }),
    recordStop: async () => {},
  };
  return { stopper, cut };
}

afterEach(() => {
  resetProcessRegistryForTests();
  runsTesting.resetActiveEmbeddedRuns();
  resetSubagentRegistryForTests({ persist: false });
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

/** The session's row as the store holds it now. */
function rowOf(key: string): SessionEntry | undefined {
  return getSessionEntry(String(cfg.session?.store), key);
}

function managerRun(): SubagentRunRecord {
  const run = getSubagentRunByChildSessionKey(MANAGER);
  if (!run) {
    throw new Error("the manager's run is seeded in beforeEach");
  }
  return run;
}

describe("stopping a manager stops its whole branch", () => {
  it("reaches the teammate helper and the run it started, which the registry walk missed", async () => {
    const result = await killControlledSubagentRun({
      cfg,
      controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
      entry: managerRun(),
    });

    expect(result.status).toBe("ok");
    for (const key of [MANAGER, WORKER, HELPER, HELPER_RUN]) {
      expect(aborts.get(key), key).toBe(1);
    }
    expect(getSubagentRunByChildSessionKey(HELPER_RUN)?.endedAt).toBeTypeOf("number");
    expect(result).toMatchObject({ cascadeKilled: 3 });
  });

  // Arc for coding: "a manager can start a harness at once and stop it at once".
  it("cuts the coding harness's running turn with the rest, keeps its session and halts it", async () => {
    const { stopper, cut } = harnessStopper();
    const release = registerSessionStopper(stopper);
    try {
      const result = await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: managerRun(),
      });

      expect(cut).toEqual([HARNESS]);
      expect(result).toMatchObject({ status: "ok", cascadeKilled: 4 });
      expect(rowOf(HARNESS)).toMatchObject({ sessionId: `sid-${HARNESS}`, haltedBy: MAIN });
    } finally {
      release();
    }
  });

  // mai, 1 Dec 2026 (T-59c7588d86f3): an idle harness halted with its branch kept its adapter process, a process
  // stream on its paired computer, until the computer's cap refused every new session.
  it("ends the processes of every harness session the stop walked, idle ones included, and of none outside it", async () => {
    const { stopper } = harnessStopper([]);
    const ended: string[] = [];
    const release = registerSessionStopper({
      ...stopper,
      endHarnessProcesses: (sessionKey) => {
        ended.push(sessionKey);
        return true;
      },
    });
    try {
      await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: managerRun(),
      });

      expect(ended).toContain(HARNESS);
      expect(ended).not.toContain(OUTSIDER);
      expect(ended).not.toContain(MAIN);
    } finally {
      release();
    }
  });

  it("never stops a session a stale catalogue row files under the branch", async () => {
    await killControlledSubagentRun({
      cfg,
      controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
      entry: managerRun(),
    });
    expect(aborts.get(OUTSIDER)).toBeUndefined();
    expect(getSubagentRunByChildSessionKey(OUTSIDER)?.endedAt).toBeUndefined();
  });

  it("the spawner's own kill, with the rule before arc, stops the whole branch too", async () => {
    const result = await killControlledSubagentRun({
      cfg,
      controller: resolveSubagentController({ cfg, agentSessionKey: MAIN }),
      entry: managerRun(),
    });
    expect(result.status).toBe("ok");
    expect(aborts.get(HELPER)).toBe(1);
    expect(aborts.get(HELPER_RUN)).toBe(1);
  });

  it("a registry child whose run ended but whose session runs again is stopped, once", async () => {
    const worker = getSubagentRunByChildSessionKey(WORKER);
    if (!worker) {
      throw new Error("the worker's run is seeded in beforeEach");
    }
    // Its registry run finished; a later message woke the session, which is
    // working again with no new run in the registry.
    worker.endedAt = 2;
    worker.outcome = { status: "ok" };

    const result = await killControlledSubagentRun({
      cfg,
      controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
      entry: managerRun(),
    });

    expect(result.status).toBe("ok");
    expect(aborts.get(WORKER)).toBe(1);
    expect(aborts.get(HELPER)).toBe(1);
  });

  it("the operator's admin kill stops the whole branch", async () => {
    const result = await killSubagentRunAdmin({ cfg, sessionKey: MANAGER });
    expect(result).toMatchObject({ found: true, killed: true });
    expect(aborts.get(HELPER)).toBe(1);
    expect(aborts.get(HELPER_RUN)).toBe(1);
    expect(aborts.get(OUTSIDER)).toBeUndefined();
    expect(aborts.get(MAIN)).toBeUndefined();
  });

  // Roll 103 (2026-11-17): a kill over HTTP of a worker a teammate start made
  // answered killed:false and did nothing, because the registry never held it.
  describe("the operator's admin kill of a session the registry never held (a teammate's start)", () => {
    it("cuts its running turn and what runs below it, and halts it", async () => {
      const result = await killSubagentRunAdmin({ cfg, sessionKey: HELPER });

      expect(result).toMatchObject({ found: true, killed: true, ended: true });
      expect(aborts.get(HELPER)).toBe(1);
      expect(aborts.get(HELPER_RUN)).toBe(1);
      expect(aborts.get(WORKER)).toBeUndefined();
      expect(rowOf(HELPER)).toMatchObject({ sessionId: `sid-${HELPER}`, haltedBy: "operator" });
    });

    it("leaves a top-level chat alone: it is the operator's own, and no session below another", async () => {
      const result = await killSubagentRunAdmin({ cfg, sessionKey: OTHER_ROOT });

      expect(result).toEqual({ found: false, killed: false });
      expect(aborts.get(OTHER_ROOT)).toBeUndefined();
      expect(rowOf(OTHER_ROOT)?.haltedAt).toBeUndefined();
    });

    it("ends it when it is idle too, as a kill ends an idle session: killed is false, ended is true", async () => {
      runsTesting.resetActiveEmbeddedRuns();
      markSubagentRunTerminated({ runId: `run-${HELPER_RUN}`, childSessionKey: HELPER_RUN, reason: "ended earlier" });

      const result = await killSubagentRunAdmin({ cfg, sessionKey: HELPER });

      expect(result).toMatchObject({ found: true, killed: false, ended: true });
      expect(rowOf(HELPER)?.haltedAt).toBeTypeOf("number");
    });
  });

  it("an admin kill of an idle session the registry holds ends it, and says so", async () => {
    runsTesting.resetActiveEmbeddedRuns();
    for (const key of [WORKER, HELPER_RUN]) {
      markSubagentRunTerminated({ runId: `run-${key}`, childSessionKey: key, reason: "ended earlier" });
    }

    const result = await killSubagentRunAdmin({ cfg, sessionKey: WORKER });

    expect(result).toMatchObject({ found: true, killed: false, ended: true });
    expect(rowOf(WORKER)?.haltedAt).toBeTypeOf("number");
  });
});

// Roll 103: the kill cut a worker's turn, the turn let go of the note it held, and the
// drain gave the note to the session being killed before its halt was written. A stop
// fences the session as it cuts the turn, and the halt lifts the fence when it is done
// (`halt-fence.ts`); the delivery service claims nothing for a fenced session, and drops
// what a halted one queued before its halt (`session-input/pre-halt.ts`).
describe("a stop fences the session until its halt is done", () => {
  /** The gateway's stopper, noting who is fenced when the halt sweeps each session. */
  function noting() {
    const fencedAtSweep: string[][] = [];
    const release = registerSessionStopper({
      stopRuns: () => [],
      cancelHarnessTurn: () => false,
      quiet: async () => {
        fencedAtSweep.push(fencedSessions());
        return { wakes: [], queuedInputs: 0 };
      },
      recordStop: async () => {},
    });
    return { fencedAtSweep, release };
  }

  it.each([
    [
      "oc_subagents kill",
      () =>
        killControlledSubagentRun({
          cfg,
          controller: resolveSubagentController({ cfg, agentSessionKey: MANAGER }),
          entry: getSubagentRunByChildSessionKey(WORKER)!,
        }),
    ],
    [
      "worker_cancel, which stops a session by its key",
      () => stopSessionByKey({ cfg, sessionKey: WORKER, stopperKey: MANAGER }),
    ],
    ["the operator's admin kill", () => killSubagentRunAdmin({ cfg, sessionKey: WORKER })],
  ])(
    "%s: fenced when the halt sweeps it, lifted when the halt is done, and a row queued before is then dropped",
    async (_how, stop) => {
      const { fencedAtSweep, release } = noting();
      try {
        await stop();

        expect(fencedAtSweep.flat()).toContain(WORKER);
        expect(fencedSessions()).toEqual([]);
        const guard = createGatewayPreHaltGuard();
        const payload = { version: 1, input: { kind: "user", text: "Add a section." } };
        expect(guard.shouldDrop({ sessionKey: WORKER, createdAt: 1, payload } as never)).toBe(true);
        expect(guard.shouldDrop({ sessionKey: WORKER, createdAt: Date.now() + 60_000, payload } as never)).toBe(false);
      } finally {
        release();
      }
    },
  );

  it("a session below it that is stopped with it is fenced and halted too, and one outside the branch is neither", async () => {
    const { fencedAtSweep, release } = noting();
    try {
      await stopSessionByKey({ cfg, sessionKey: WORKER, stopperKey: MANAGER });

      expect(fencedAtSweep.flat()).toEqual(expect.arrayContaining([WORKER, HELPER_RUN]));
      expect(fencedAtSweep.flat()).not.toContain(OUTSIDER);
      const guard = createGatewayPreHaltGuard();
      expect(guard.shouldDrop({ sessionKey: OUTSIDER, createdAt: 1 } as never)).toBe(false);
      expect(guard.shouldDrop({ sessionKey: MANAGER, createdAt: 1 } as never)).toBe(false);
    } finally {
      release();
    }
  });

  // The operator's own Stop and a turn that simply ends never come through a manager's stop:
  // no fence, no `haltedAt`, so the guard has nothing to hold or drop for such a session.
  it("a session nobody's manager stopped is not fenced or halted, so its queue is delivered as before", () => {
    expect(fencedSessions()).toEqual([]);
    expect(rowOf(WORKER)?.haltedAt).toBeUndefined();
    const guard = createGatewayPreHaltGuard();
    expect(guard.heldSessions()).toEqual([]);
    expect(guard.shouldDrop({ sessionKey: WORKER, createdAt: 1 } as never)).toBe(false);
  });

  it("a stop that halts nothing, of a session that had finished, leaves no fence behind", async () => {
    runsTesting.resetActiveEmbeddedRuns();
    for (const key of [WORKER, HELPER, HELPER_RUN]) {
      markSubagentRunTerminated({ runId: `run-${key}`, childSessionKey: key, reason: "ended earlier" });
    }

    await stopSessionByKey({ cfg, sessionKey: WORKER, stopperKey: MANAGER });

    expect(fencedSessions()).toEqual([]);
    expect(rowOf(WORKER)?.haltedAt).toBeUndefined();
  });
});

// `worker_cancel` names a job worker by its key and has no run in hand: the
// ledger says it is a worker, not the caller's place above it.
describe("stopping a session by its key, as worker_cancel does", () => {
  it("cuts the session's turn and what runs below it, halts it by the caller, and leaves what is above", async () => {
    const notices: Array<{ sessionKey: string; text: string }> = [];
    const release = registerSessionStopper({
      stopRuns: () => [],
      cancelHarnessTurn: () => false,
      quiet: async () => ({ wakes: [], queuedInputs: 0 }),
      recordStop: async (notice) => {
        notices.push(notice);
      },
    });
    try {
      const result = await stopSessionByKey({ cfg, sessionKey: WORKER, stopperKey: MANAGER });

      expect(result).toMatchObject({ abortedRun: true, cascadeKilled: 2 });
      expect(aborts.get(WORKER)).toBe(1);
      expect(aborts.get(HELPER)).toBe(1);
      expect(aborts.get(HELPER_RUN)).toBe(1);
      expect(aborts.get(MANAGER)).toBeUndefined();
      expect(aborts.get(MAIN)).toBeUndefined();
      // Kept, and halted by the session that asked.
      expect(rowOf(WORKER)).toMatchObject({ sessionId: `sid-${WORKER}`, haltedBy: MANAGER });
      expect(rowOf(MANAGER)?.haltedAt).toBeUndefined();
      expect(notices.find((notice) => notice.sessionKey === WORKER)?.text).toContain(
        "your manager, stopped this session",
      );
    } finally {
      release();
    }
  });

  // Frank, 2026-11-17: the wakes a halt removes are kept on the halted row, so
  // a session that takes the position over has them again.
  it("keeps on the halted row the wakes the halt removed", async () => {
    const deadline = {
      dueAtMs: 9,
      job: {
        name: "Timer: the deadline",
        enabled: true,
        schedule: { kind: "at" as const, at: "2026-12-01T09:00:00.000Z" },
        sessionTarget: `session:${WORKER}` as const,
        wakeMode: "now" as const,
        payload: { kind: "sessionInput" as const, systemMessage: "Report.", uiMessage: "Report", maxRuns: 1 },
      },
    };
    const release = registerSessionStopper({
      stopRuns: () => [],
      cancelHarnessTurn: () => false,
      quiet: async (sessionKey) =>
        sessionKey === WORKER
          ? { wakes: ["deadline"], removed: [deadline], queuedInputs: 0 }
          : { wakes: [], queuedInputs: 0 },
      recordStop: async () => {},
    });
    try {
      await stopSessionByKey({ cfg, sessionKey: WORKER, stopperKey: MANAGER });

      expect(rowOf(WORKER)).toMatchObject({ haltedBy: MANAGER, haltedWakes: [deadline] });
      expect(rowOf(HELPER)?.haltedWakes).toBeUndefined();
    } finally {
      release();
    }
  });

  // Skills run A, 2026-11-17: what a person or a teammate wrote to the worker
  // that it had not read is dropped by the halt, and kept for the position.
  it("keeps on the halted row the messages the halt dropped", async () => {
    const dropped = {
      idempotencyKey: "operator-1",
      queuedAt: 3,
      from: "operator",
      preview: "Turn one section into a checklist.",
      input: { text: "Turn one section into a checklist." },
    };
    const release = registerSessionStopper({
      stopRuns: () => [],
      cancelHarnessTurn: () => false,
      quiet: async (sessionKey) =>
        sessionKey === WORKER ? { wakes: [], queuedInputs: 1, inputs: [dropped] } : { wakes: [], queuedInputs: 0 },
      recordStop: async () => {},
    });
    try {
      await stopSessionByKey({ cfg, sessionKey: WORKER, stopperKey: MANAGER });

      expect(rowOf(WORKER)).toMatchObject({ haltedBy: MANAGER, haltedInputs: [dropped] });
      expect(rowOf(HELPER)?.haltedInputs).toBeUndefined();
    } finally {
      release();
    }
  });

  it("cuts a turn a later message started, after the worker's registry run had ended", async () => {
    const worker = getSubagentRunByChildSessionKey(WORKER);
    if (!worker) {
      throw new Error("the worker's run is seeded in beforeEach");
    }
    // The run the worker was spawned with finished; a resume or a nudge woke
    // the session, which is working again with no new run in the registry.
    worker.endedAt = 2;
    worker.outcome = { status: "ok" };

    const result = await stopSessionByKey({ cfg, sessionKey: WORKER, stopperKey: MANAGER });

    expect(result.abortedRun).toBe(true);
    expect(aborts.get(WORKER)).toBe(1);
  });

  it("reports no turn cut for a session with nothing running, and halts nothing", async () => {
    runsTesting.resetActiveEmbeddedRuns();
    for (const key of [WORKER, HELPER, HELPER_RUN]) {
      markSubagentRunTerminated({ runId: `run-${key}`, childSessionKey: key, reason: "ended earlier" });
    }

    const result = await stopSessionByKey({ cfg, sessionKey: WORKER, stopperKey: MANAGER });

    expect(result).toMatchObject({ abortedRun: false, cascadeKilled: 0 });
    expect(result.halted).toBeUndefined();
    expect(rowOf(WORKER)?.haltedAt).toBeUndefined();
  });

  it("cuts a coding harness's running turn and keeps its session, halted by the caller", async () => {
    const { stopper, cut } = harnessStopper();
    const release = registerSessionStopper(stopper);
    try {
      const result = await stopSessionByKey({ cfg, sessionKey: HARNESS, stopperKey: MANAGER });

      expect(result).toMatchObject({ abortedRun: true });
      expect(cut).toEqual([HARNESS]);
      expect(rowOf(HARNESS)).toMatchObject({ sessionId: `sid-${HARNESS}`, haltedBy: MANAGER });
    } finally {
      release();
    }
  });
});

// A manager is told when a session below it is stopped by someone else
// (agents/session-end-notice.ts). Only the halt knows who stopped it, and it
// asks for the stopped session alone: every other session it reaches has its
// manager inside the stopped branch.
describe("the manager above a stopped session hears it", () => {
  it("is asked for once, for the stopped session and its stopper, never for a session below it", async () => {
    await stopSessionByKey({ cfg, sessionKey: HELPER, stopperKey: MAIN });

    expect(aborts.get(HELPER_RUN)).toBe(1);
    expect(rowOf(HELPER)?.haltedBy).toBe(MAIN);
    expect(rowOf(HELPER_RUN)?.haltedBy).toBe(MAIN);
    expect(managerTold.calls).toEqual([{ sessionKey: HELPER, stopperKey: MAIN, stoppedAtMs: expect.any(Number) }]);
  });

  it("is asked for an idle stopped session the halt still reached, through its timer", async () => {
    runsTesting.resetActiveEmbeddedRuns();
    for (const key of [WORKER, HELPER_RUN]) {
      markSubagentRunTerminated({ runId: `run-${key}`, childSessionKey: key, reason: "ended earlier" });
    }
    const release = registerSessionStopper({
      stopRuns: () => [],
      cancelHarnessTurn: () => false,
      quiet: async (sessionKey) => ({ wakes: sessionKey === HELPER ? ["timer-helper"] : [], queuedInputs: 0 }),
      recordStop: async () => {},
    });
    try {
      await stopSessionByKey({ cfg, sessionKey: HELPER, stopperKey: MAIN });
    } finally {
      release();
    }

    expect(rowOf(HELPER)?.haltedBy).toBe(MAIN);
    expect(managerTold.calls.map((call) => call.sessionKey)).toEqual([HELPER]);
  });

  it("is not asked for a session that had finished with nothing pending, which the stop left as it was", async () => {
    runsTesting.resetActiveEmbeddedRuns();
    for (const key of [WORKER, HELPER_RUN]) {
      markSubagentRunTerminated({ runId: `run-${key}`, childSessionKey: key, reason: "ended earlier" });
    }

    await stopSessionByKey({ cfg, sessionKey: HELPER, stopperKey: MAIN });

    expect(rowOf(HELPER)?.haltedAt).toBeUndefined();
    expect(managerTold.calls).toEqual([]);
  });

  it("is asked as the operator's for the operator's own kill", async () => {
    await killSubagentRunAdmin({ cfg, sessionKey: MANAGER });

    expect(managerTold.calls).toEqual([{ sessionKey: MANAGER, stoppedAtMs: expect.any(Number) }]);
  });

  it("is never asked by kill all: the caller is the manager of everything it stops first", async () => {
    await killAllControlledSubagentRuns({
      cfg,
      controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
      runs: listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: MAIN }),
    });

    expect(aborts.get(MANAGER)).toBeDefined();
    expect(managerTold.calls).toEqual([]);
  });
});

describe("kill all", () => {
  it("reads the tree below the caller, not one branch per run it owns, and still stops it all", async () => {
    // Three more runs of the caller's own, two of them long finished.
    for (const [index, ended] of [
      [1, true],
      [2, true],
      [3, false],
    ] as const) {
      addSubagentRunForTests({
        runId: `run-extra-${index}`,
        childSessionKey: `agent:main:subagent:extra-${index}`,
        controllerSessionKey: MAIN,
        requesterSessionKey: MAIN,
        requesterDisplayKey: MAIN,
        task: "extra",
        cleanup: "keep",
        createdAt: 1,
        startedAt: 1,
        ...(ended ? { endedAt: 2, outcome: { status: "ok" } } : {}),
      } as SubagentRunRecord);
    }
    // Imported here, not at the top: a static import would load the config
    // module ahead of the harness that stands in for it.
    const sessionTeam = await import("../chat-catalog/session-team.js");
    const reads = vi.spyOn(sessionTeam, "readSessionTeamBranchPages");
    try {
      const controller = resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" });
      const result = await killAllControlledSubagentRuns({
        cfg,
        controller,
        runs: listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: MAIN }),
      });

      expect(result.status).toBe("ok");
      expect(new Set(reads.mock.calls.map(([params]) => params.sessionKey))).toEqual(new Set([MAIN]));
      for (const key of [MANAGER, WORKER, HELPER, HELPER_RUN]) {
        expect(aborts.get(key), key).toBe(1);
      }
    } finally {
      reads.mockRestore();
    }
  });
});

describe("stopping a coding-harness session itself", () => {
  /** The harness as the kill tool sees it: a run view built from its row. */
  const harnessView = () =>
    buildSpawnedSessionRunView({
      childSessionKey: HARNESS,
      controllerSessionKey: MANAGER,
      entry: { sessionId: `sid-${HARNESS}`, updatedAt: 1 } as SessionEntry & { sessionId: string },
    });

  // The view above reads ended (its row says nothing of the turn): the cut is asked all the same.
  it("cuts its running turn even when its row trails the turn", async () => {
    const { stopper, cut } = harnessStopper();
    const release = registerSessionStopper(stopper);
    try {
      const result = await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: harnessView(),
      });

      expect(result).toMatchObject({ status: "ok", sessionKey: HARNESS });
      expect(cut).toEqual([HARNESS]);
    } finally {
      release();
    }
  });

  it("cuts nothing when no turn of it runs", async () => {
    const { stopper, cut } = harnessStopper([]);
    const release = registerSessionStopper(stopper);
    try {
      const result = await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: harnessView(),
      });

      expect(result).toMatchObject({ status: "done", sessionKey: HARNESS });
      expect(cut).toEqual([]);
    } finally {
      release();
    }
  });

  // Roll 52 on mai: the harness queued for a lock and ended its turn, as the
  // `lock` description says; the kill found nothing pending and left it, and
  // the grant started it again. A queued claim is pending work: the halt takes
  // the harness out of the queue, so the release that follows grants no one.
  it("halts it when it is idle but queued on a lock, and a later release grants no one", async () => {
    const { stopper } = harnessStopper([]);
    const release = registerSessionStopper(stopper);
    const delivered: DeliverSessionInputParams[] = [];
    setLockServiceDepsForTests({
      deliver: async (params) => {
        delivered.push(params);
        return { deliveryId: `d${delivered.length}`, status: "queued" };
      },
    });
    try {
      const wait = readLockClaim({ resource: "lc-wait", reason: "roll 52 wait check", ttl_minutes: 10 });
      if ("error" in wait) {
        throw new Error(wait.error);
      }
      await claimLock({ sessionKey: MANAGER, agentId: "main" }, wait, { queue: false });
      expect(await claimLock({ sessionKey: HARNESS, agentId: "codex" }, wait, { queue: true })).toMatchObject({
        status: "queued",
      });

      const result = await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: harnessView(),
      });

      expect(result).toMatchObject({ status: "done", halted: [{ label: HARNESS, why: ["lock wait"] }] });
      expect(rowOf(HARNESS)).toMatchObject({ haltedAt: expect.any(Number), haltedBy: MAIN });
      expect((await releaseLock(MANAGER, "lc-wait")).board).toEqual([]);
      expect(delivered).toEqual([]);
    } finally {
      setLockServiceDepsForTests(null);
      release();
    }
  });

  it("reads a harness whose row says a turn runs as active", () => {
    const view = buildSpawnedSessionRunView({
      childSessionKey: HARNESS,
      controllerSessionKey: MANAGER,
      entry: {
        sessionId: `sid-${HARNESS}`,
        updatedAt: 1,
        acp: { agent: "codex", mode: "persistent", state: "running" },
      } as SessionEntry & { sessionId: string },
    });
    expect(view.endedAt).toBeUndefined();
  });

  // The queue lane's `queued` state (d986138fba): stopped now, the turn never starts.
  it("reads a session whose turn waits in a lane to start as active", () => {
    const QUEUED = "agent:main:subagent:queued-only";
    const entry = { sessionId: "sid-queued-only", updatedAt: 1 } as SessionEntry & { sessionId: string };
    const view = () => buildSpawnedSessionRunView({ childSessionKey: QUEUED, controllerSessionKey: MANAGER, entry });
    expect(view().endedAt).toBeDefined();

    noteRunQueued({
      runId: "run-queued",
      sessionKey: QUEUED,
      sessionId: entry.sessionId,
      lane: "main",
      info: { queuedAhead: 2, activeCount: 4, current: () => ({ queuedAhead: 2, activeCount: 4 }) },
    });
    try {
      expect(view().endedAt).toBeUndefined();
    } finally {
      resetQueuedRunsForTest();
    }
  });

  it("stops what runs below a harness too", async () => {
    addSubagentRunForTests({
      runId: "run-harness-child",
      childSessionKey: "agent:main:subagent:harness-child",
      controllerSessionKey: HARNESS,
      requesterSessionKey: HARNESS,
      requesterDisplayKey: HARNESS,
      task: "started by the harness",
      cleanup: "keep",
      createdAt: 1,
      startedAt: 1,
    } as SubagentRunRecord);
    const { stopper } = harnessStopper();
    const release = registerSessionStopper(stopper);
    try {
      const result = await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: harnessView(),
      });

      expect(result).toMatchObject({ status: "ok", cascadeKilled: 1 });
      expect(getSubagentRunByChildSessionKey("agent:main:subagent:harness-child")?.endedAt).toBeTypeOf("number");
    } finally {
      release();
    }
  });
});

// A turn the input queue handed over is no registered run until its start. A stop in between answered "no turn
// running", and the turn then ran.
describe("a stop that lands while a turn of the session is starting", () => {
  /** The gateway's stopper, holding the runs in `registered` to cut. */
  function gatewayStopper(registered: string[]) {
    const stopRuns = vi.fn(({ sessionKey }: { sessionKey: string }) => (sessionKey === HELPER ? registered : []));
    const stopper: SessionStopper = {
      stopRuns,
      cancelHarnessTurn: () => false,
      quiet: async () => ({ wakes: [], queuedInputs: 0 }),
      recordStop: async () => {},
    };
    return { stopper, stopRuns };
  }

  /** HELPER alone, with nothing below it and no registered run of its own. */
  async function killHelper(stopper: SessionStopper) {
    runsTesting.resetActiveEmbeddedRuns();
    resetSubagentRegistryForTests({ persist: false });
    const entry = sessionRunViewForKey({ cfg, sessionKey: HELPER });
    if (!entry) {
      throw new Error("the helper's row is seeded in beforeEach");
    }
    const release = registerSessionStopper(stopper);
    try {
      return await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry,
        alone: true,
      });
    } finally {
      release();
    }
  }

  afterEach(() => {
    resetTurnBudgetForTests();
  });

  it("cuts a turn that waits for a free turn place, and halts the session", async () => {
    configureTurnBudget({ budget: 1 });
    const releaseBusy = await acquireTurnSlot({ class: "interactive", sessionKey: OTHER_ROOT });
    const waiting = acquireTurnSlot({ class: "background", sessionKey: HELPER });
    const { stopper, stopRuns } = gatewayStopper(["run-waiting"]);

    const result = await killHelper(stopper);

    expect(stopRuns).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: HELPER, abortReason: "manager_stop" }));
    expect(result).toMatchObject({ status: "ok", sessionKey: HELPER });
    expect(result.text).not.toContain("no turn running");
    expect(rowOf(HELPER)).toMatchObject({ haltedAt: expect.any(Number), haltedBy: MAIN });
    releaseBusy();
    (await waiting)();
  });

  it("cuts a turn the gateway has accepted, and does not call it still starting", async () => {
    const turn = handOverSessionTurn({ sessionKey: HELPER, runId: "run-next" });
    turn.accepted();
    try {
      const result = await killHelper(gatewayStopper(["run-accepted"]).stopper);
      expect(result).toMatchObject({ status: "ok", sessionKey: HELPER });
      expect(result).not.toHaveProperty("stillStarting");
    } finally {
      turn.end();
    }
  });

  it("says that a turn is starting when there is nothing of it to cut yet", async () => {
    const turn = handOverSessionTurn({ sessionKey: HELPER, runId: "run-next" });
    try {
      const result = await killHelper(gatewayStopper([]).stopper);
      expect(result).toMatchObject({ status: "done", sessionKey: HELPER, stillStarting: [HELPER] });
      expect(result.text).toContain("had no turn running yet.");
      expect(result.text).toContain("is still starting and could not be cut: stop it again in a moment.");
      expect(rowOf(HELPER)).toMatchObject({ haltedAt: expect.any(Number) });
    } finally {
      turn.end();
    }
  });

  // A turn is kept until it has unwound, so that it is kept says nothing of one that is starting.
  it("does not call a cut turn that is still unwinding a starting one", async () => {
    const turn = handOverSessionTurn({ sessionKey: HELPER, runId: "run-next" });
    turn.accepted();
    try {
      const result = await killHelper(gatewayStopper([]).stopper);
      expect(result).not.toHaveProperty("stillStarting");
      expect(result.text).not.toContain("still starting");
    } finally {
      turn.end();
    }
  });

  it("names a session below the stopped one, and one a stop of everything reaches, whose turn is starting", async () => {
    const controller = resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" });
    const turn = handOverSessionTurn({ sessionKey: HELPER, runId: "run-next" });
    try {
      const killed = await killControlledSubagentRun({ cfg, controller, entry: managerRun() });
      expect(killed).toMatchObject({ status: "ok", stillStarting: [HELPER] });
      expect(killed.text).toContain("is still starting and could not be cut");

      const all = await killAllControlledSubagentRuns({
        cfg,
        controller,
        runs: listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: MAIN }),
      });
      expect(all).toMatchObject({ status: "ok", stillStarting: [HELPER] });
    } finally {
      turn.end();
    }
  });

  describe("below the stopped session, where the session's last run has ended", () => {
    /** WORKER's registry run ended and nothing of it runs: only a turn on its way says it is at work. */
    function endWorkersRun() {
      runsTesting.resetActiveEmbeddedRuns();
      markSubagentRunTerminated({ runId: `run-${WORKER}`, childSessionKey: WORKER, reason: "ended earlier" });
    }
    const killManager = () =>
      killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: managerRun(),
      });

    it("names its next turn while that is being prepared", async () => {
      endWorkersRun();
      const turn = handOverSessionTurn({ sessionKey: WORKER, runId: "run-next" });
      try {
        const killed = await killManager();
        expect(killed).toMatchObject({ status: "ok", stillStarting: [WORKER] });
        expect(killed.text).toContain("is still starting and could not be cut");
      } finally {
        turn.end();
      }
    });

    it("cuts its next turn once the gateway has accepted it", async () => {
      endWorkersRun();
      const turn = handOverSessionTurn({ sessionKey: WORKER, runId: "run-next" });
      turn.accepted();
      const stopRuns = vi.fn(({ sessionKey }: { sessionKey: string }) => (sessionKey === WORKER ? ["run-next"] : []));
      const release = registerSessionStopper({ ...gatewayStopper([]).stopper, stopRuns });
      try {
        const killed = await killManager();
        expect(stopRuns).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: WORKER }));
        expect(killed).not.toHaveProperty("stillStarting");
      } finally {
        release();
        turn.end();
      }
    });
  });

  it("does not ask for another stop of a turn that was cut while it waits for its place", async () => {
    configureTurnBudget({ budget: 1 });
    const releaseBusy = await acquireTurnSlot({ class: "interactive", sessionKey: OTHER_ROOT });
    const turn = handOverSessionTurn({ sessionKey: HELPER, runId: "run-next" });
    turn.accepted();
    const waiting = acquireTurnSlot({ class: "background", sessionKey: HELPER });
    try {
      const result = await killHelper(gatewayStopper([]).stopper);
      expect(result.text).not.toContain("still starting");
    } finally {
      turn.end();
      releaseBusy();
      (await waiting)();
    }
  });

  it("answers an idle session as before", async () => {
    const result = await killHelper(gatewayStopper([]).stopper);
    expect(result).toMatchObject({ status: "done", sessionKey: HELPER });
    expect(result.text).toContain("had no turn running.");
    expect(result.text).not.toContain("still starting");
  });
});

describe("stopping a branch in a big team", () => {
  function seedCatalogue(lead: string, depth: number, count: number, prefix: string): void {
    const db = getChatCatalogDb();
    const insert = db.prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
       VALUES (?, ?, 'main', ?, ?, ?, 0, '2026-11-10', '2026-11-10')`,
    );
    db.exec("BEGIN");
    for (let index = 0; index < count; index += 1) {
      const key = `agent:main:subagent:${prefix}-${String(index).padStart(4, "0")}`;
      insert.run(key, `sid-${key}`, lead, MAIN, depth);
    }
    db.exec("COMMIT");
  }

  it("reaches its own helpers however many sessions the team holds under another manager", async () => {
    // A sibling manager with more than one read's worth at the worker's depth,
    // sorting ahead of it.
    seedCatalogue(OTHER_ROOT, 2, 1001, "aaa");
    const result = await killControlledSubagentRun({
      cfg,
      controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
      entry: managerRun(),
    });
    expect(result.status).toBe("ok");
    expect(aborts.get(HELPER)).toBe(1);
    expect(aborts.get(HELPER_RUN)).toBe(1);
  });

  /**
   * More finished helpers than one read holds, nearest level first, and a live
   * teammate helper one level below the first of them: the case a capped read
   * never reaches, however often the stop is repeated (re-check probe F).
   */
  function seedLiveHelperBehindFinishedOnes(lead: string, depth: number, prefix: string): string {
    seedCatalogue(lead, depth, 1001, prefix);
    const finished = `agent:main:subagent:${prefix}-0000`;
    const live = `agent:writer:subagent:a2a-live-${prefix}`;
    getChatCatalogDb()
      .prepare(
        `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
         VALUES (?, ?, 'writer', ?, ?, ?, 0, '2026-11-10', '2026-11-10')`,
      )
      .run(live, `sid-${live}`, finished, MAIN, depth + 1);
    // The stored links that prove the live helper below; nothing has read
    // the store yet in this test, so the file can still be added to.
    const storePath = String(cfg.session?.store);
    const rows = JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, object>;
    rows[finished] = { sessionId: `sid-${finished}`, updatedAt: 1, spawnedBy: lead };
    rows[live] = { sessionId: `sid-${live}`, updatedAt: 1, spawnedBy: finished };
    fs.writeFileSync(storePath, JSON.stringify(rows), "utf-8");
    setActiveEmbeddedRun(`sid-${live}`, handleFor(live), live, "writer");
    return live;
  }

  it("a kill reaches a live helper behind more finished ones than one read holds", async () => {
    const live = seedLiveHelperBehindFinishedOnes(MANAGER, 2, "bbb");
    await killControlledSubagentRun({
      cfg,
      controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
      entry: managerRun(),
    });
    expect(aborts.get(live)).toBe(1);
  });

  it("kill all reaches a live helper behind more finished ones than one read holds", async () => {
    const live = seedLiveHelperBehindFinishedOnes(MAIN, 1, "aaa");
    const result = await killAllControlledSubagentRuns({
      cfg,
      controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
      runs: listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: MAIN }),
    });
    expect(result.status).toBe("ok");
    expect(aborts.get(live)).toBe(1);
  });
});

// A stopped helper was written up as "LLM request failed" and its chat read as
// running for 30 s more, because the stop aborted its run with no reason and
// left the gateway's record of the run alone (arc live test on mai,
// 2026-11-10). The operator's Stop showed neither: it goes through the
// gateway's own stop. The gateway's run state is stood in for by real maps.
describe("a session its manager stops is stopped the way the operator's Stop stops one", () => {
  it("ends the gateway run with the manager's reason, marks it stopped and takes it off running at once", async () => {
    const entry = (sessionKey: string, controller: AbortController): ChatAbortControllerEntry => ({
      controller,
      sessionId: `sid-${sessionKey}`,
      sessionKey,
      startedAtMs: 1,
      expiresAtMs: Number.MAX_SAFE_INTEGER,
      origin: "agent",
    });
    const helperTurn = new AbortController();
    const outsiderTurn = new AbortController();
    const controllers = new Map([
      ["run-helper-turn", entry(HELPER, helperTurn)],
      ["run-outsider-turn", entry(OUTSIDER, outsiderTurn)],
    ]);
    const stoppedRuns = new Map<string, number>();
    const frames: unknown[] = [];
    // How each registry run read at the moment its session was stopped.
    const endedReasonWhenStopped = new Map<string, string | undefined>();
    const release = registerSessionStopper({
      stopRuns: (stop) => {
        endedReasonWhenStopped.set(stop.sessionKey, getSubagentRunByChildSessionKey(stop.sessionKey)?.endedReason);
        return abortChatRunsForSessionKey(
          {
            chatAbortControllers: controllers,
            chatRunBuffers: new Map(),
            chatDeltaSentAt: new Map(),
            chatDeltaLastBroadcastLen: new Map(),
            chatAbortedRuns: stoppedRuns,
            removeChatRun: () => undefined,
            agentRunSeq: new Map(),
            broadcast: (_event, payload) => frames.push(payload),
            nodeSendToSession: () => {},
          },
          stop,
        ).runIds;
      },
      cancelHarnessTurn: () => false,
      quiet: async () => ({ wakes: [], queuedInputs: 0 }),
      recordStop: async () => {},
    });
    try {
      const result = await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: managerRun(),
      });

      expect(result.status).toBe("ok");
      expect(helperTurn.signal.aborted).toBe(true);
      expect(readAbortReason(helperTurn.signal.reason)).toBe("manager_stop");
      // server-chat reads this mark to record the run's end as a stop, not a failure.
      expect(stoppedRuns.has("run-helper-turn")).toBe(true);
      // chat.activity reads this map for "running".
      expect(controllers.has("run-helper-turn")).toBe(false);
      expect(frames).toContainEqual(
        expect.objectContaining({ sessionKey: HELPER, state: "aborted", abortReason: "manager_stop" }),
      );
      expect(aborts.get(HELPER)).toBe(1);
      expect(outsiderTurn.signal.aborted).toBe(false);
      expect(controllers.has("run-outsider-turn")).toBe(true);
      // Marked killed before it is stopped, so the stopped run's own end finds
      // the mark and the registry keeps the kill's record (subagent-registry.ts).
      for (const key of [MANAGER, WORKER, HELPER_RUN]) {
        expect(endedReasonWhenStopped.get(key), key).toBe("subagent-killed");
      }
    } finally {
      release();
    }
  });
});

// Arc run 1 on mai: the stop ended the running worker, but the halted manager
// was idle, so nothing of it was reached. Its own timer woke it ten minutes
// later; nothing told it it had been halted, and it replaced the worker and
// finished the cancelled work. The gateway's scheduler and transcripts are
// stood in for by the stopper the gateway registers.
describe("a manager's stop keeps its branch stopped", () => {
  function recordingStopper() {
    const wakesOf = new Map<string, string[]>([
      [MANAGER, ["timer-manager"]],
      [WORKER, ["timer-worker"]],
      [OUTSIDER, ["timer-outsider"]],
      [MAIN, ["timer-main"]],
    ]);
    const cancelled: string[] = [];
    const notices: Array<{ sessionKey: string; text: string; idempotencyKey: string }> = [];
    const stopper: SessionStopper = {
      stopRuns: () => [],
      cancelHarnessTurn: () => false,
      quiet: async (sessionKey) => {
        cancelled.push(sessionKey);
        const wakes = wakesOf.get(sessionKey) ?? [];
        wakesOf.delete(sessionKey);
        return { wakes, queuedInputs: 0 };
      },
      recordStop: async (notice) => {
        notices.push(notice);
      },
    };
    return { stopper, wakesOf, cancelled, notices };
  }

  const noticeTo = (notices: Array<{ sessionKey: string; text: string }>, key: string) =>
    notices.find((notice) => notice.sessionKey === key)?.text ?? "";

  /** A running background command `sessionKey` started, ended through its owner's kill. */
  function backgroundCommand(
    sessionKey: string,
    remoteKill: ProcessSession["remoteKill"] & ReturnType<typeof vi.fn> = vi.fn(async () => ({ ok: true })),
  ) {
    addSession({
      id: `cmd-${sessionKey}`,
      command: "npm run dev",
      sessionKey,
      startedAt: 1,
      maxOutputChars: 1_000,
      totalOutputChars: 0,
      pendingStdout: [],
      pendingStderr: [],
      pendingStdoutChars: 0,
      pendingStderrChars: 0,
      aggregated: "",
      tail: "",
      exited: false,
      truncated: false,
      backgrounded: true,
      remoteKill,
    });
    return remoteKill;
  }

  // Frank, 2026-11-10: "manager's halt should end background commands yes".
  it("ends the background commands of every session it halts, the idle manager's included", async () => {
    const managerCommand = backgroundCommand(MANAGER);
    const workerCommand = backgroundCommand(WORKER);
    const outsiderCommand = backgroundCommand(OUTSIDER);
    const mainCommand = backgroundCommand(MAIN);
    const { stopper } = recordingStopper();
    const release = registerSessionStopper(stopper);
    let result: Awaited<ReturnType<typeof killControlledSubagentRun>>;
    try {
      // The manager is idle: its own run has ended, so there is no run to stop.
      result = await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: { ...managerRun(), endedAt: 1 },
      });
    } finally {
      release();
    }

    expect(managerCommand).toHaveBeenCalledOnce();
    expect(workerCommand).toHaveBeenCalledOnce();
    expect(outsiderCommand).not.toHaveBeenCalled();
    expect(mainCommand).not.toHaveBeenCalled();
    expect(result).toMatchObject({ commandsEnded: 2 });
    expect(result.text).toContain("Ended 2 background commands the stopped sessions had started.");
    await vi.waitFor(() => {
      expect(getFinishedSession(`cmd-${MANAGER}`)).toMatchObject({
        status: "killed",
        exitFailure: { kind: "branch-halt" },
      });
    });
  });

  it("quiets every session in it and tells each who stopped it, the idle manager included", async () => {
    const { stopper, wakesOf, cancelled, notices } = recordingStopper();
    const release = registerSessionStopper(stopper);
    let result: Awaited<ReturnType<typeof killControlledSubagentRun>>;
    try {
      // The manager is idle: its own run has ended, so there is no run to stop.
      result = await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: { ...managerRun(), endedAt: 1 },
      });
    } finally {
      release();
    }

    // The harness is asked too, as every session in the branch is; it had nothing pending, so it is left.
    expect(new Set(cancelled)).toEqual(new Set([MANAGER, WORKER, HELPER, HELPER_RUN, HARNESS]));
    expect(wakesOf.has(MANAGER)).toBe(false);
    expect(wakesOf.has(WORKER)).toBe(false);
    expect(new Set(notices.map((notice) => notice.sessionKey))).toEqual(new Set([MANAGER, WORKER, HELPER, HELPER_RUN]));
    for (const notice of notices) {
      expect(notice.idempotencyKey.startsWith(`manager-stop:${notice.sessionKey}:`)).toBe(true);
    }
    // The kill says what the halt removed (arc lane F review, finding 1).
    expect(result).toMatchObject({ wakesRemoved: 2 });
    // Arc run 3: "one-shot timers" was printed when a repeating timer had gone
    // too, and the main chat spent a turn checking whether it had.
    const text = "text" in result ? result.text : "";
    expect(text).toContain("Removed 2 pending wakes (timers and scheduled tasks) the stopped sessions had set.");
    expect(text).not.toContain("one-shot");
  });

  // Arc lane F review, finding 2: below the first level, the stopper is not
  // the session's manager, and its own manager is the one who resumes it.
  it("names the stopper, and each session's own manager as the one who resumes it", async () => {
    const { stopper, notices } = recordingStopper();
    const release = registerSessionStopper(stopper);
    try {
      await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: managerRun(),
      });
    } finally {
      release();
    }

    expect(noticeTo(notices, MANAGER)).toContain(`"${MAIN}", your manager, stopped this session`);
    expect(noticeTo(notices, WORKER)).toContain(`"${MAIN}", above you, stopped the branch`);
    expect(noticeTo(notices, WORKER)).toContain(`your own manager, "${MANAGER}", tells you to resume`);
    expect(noticeTo(notices, HELPER)).toContain(`your own manager, "${WORKER}", tells you to resume`);
    expect(noticeTo(notices, HELPER_RUN)).toContain(`a message from "${HELPER}" resumes you`);
  });

  // Review of the background-command halt, finding 1: a command whose kill
  // failed (the paired computer is offline) is not counted, and the kill says so.
  it("says which background commands it could not end", async () => {
    backgroundCommand(
      WORKER,
      vi.fn(async () => {
        throw new Error("node not connected");
      }),
    );
    const { stopper } = recordingStopper();
    const release = registerSessionStopper(stopper);
    let result: Awaited<ReturnType<typeof killControlledSubagentRun>>;
    try {
      result = await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: managerRun(),
      });
    } finally {
      release();
    }
    expect(result).toMatchObject({ commandsNotEnded: [`cmd-${WORKER}`] });
    expect(result).not.toHaveProperty("commandsEnded");
    expect(result.text).toContain(`Could not end 1 background command (cmd-${WORKER}); it may still be running.`);
  });

  // End to end with a real process: the worker's command is ended by its
  // manager's stop, its whole process group gone.
  it("ends a real background command of a session in the branch", async () => {
    const tool = createExecTool({ security: "full", ask: "off", sessionKey: WORKER });
    const started = await tool.execute("call", { command: "sleep 30", background: true });
    const id = (started.details as { sessionId: string }).sessionId;
    const pid = getSession(id)?.pid ?? 0;
    expect(pid).toBeGreaterThan(0);
    const { stopper } = recordingStopper();
    const release = registerSessionStopper(stopper);
    let result: Awaited<ReturnType<typeof killControlledSubagentRun>>;
    try {
      result = await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: managerRun(),
      });
    } finally {
      release();
    }
    expect(result).toMatchObject({ commandsEnded: 1 });
    expect(getFinishedSession(id)).toMatchObject({ status: "killed", exitFailure: { kind: "branch-halt" } });
    expect(isPidAlive(pid)).toBe(false);
  });

  // Review of the background-command halt, finding 5: kill all reaches a
  // helper with no live run whose command is still running, the same rule as
  // a targeted kill, and still leaves a finished helper with nothing running.
  it("kill all ends an idle helper's running command and halts the helper", async () => {
    const helper = "agent:writer:subagent:a2a-idle-crawler";
    const finished = "agent:writer:subagent:a2a-finished-long-ago";
    const insert = getChatCatalogDb().prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
       VALUES (?, ?, 'writer', ?, ?, 1, 0, '2026-11-10', '2026-11-10')`,
    );
    const storePath = String(cfg.session?.store);
    const rows = JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, object>;
    for (const key of [helper, finished]) {
      insert.run(key, `sid-${key}`, MAIN, MAIN);
      rows[key] = { sessionId: `sid-${key}`, updatedAt: 1, spawnedBy: MAIN, status: "done" };
    }
    fs.writeFileSync(storePath, JSON.stringify(rows), "utf-8");
    const crawl = backgroundCommand(helper);

    const { stopper, notices } = recordingStopper();
    const release = registerSessionStopper(stopper);
    try {
      await killAllControlledSubagentRuns({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        runs: listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: MAIN }),
      });
    } finally {
      release();
    }

    expect(crawl).toHaveBeenCalledOnce();
    expect(rowOf(helper)?.haltedAt).toEqual(expect.any(Number));
    expect(noticeTo(notices, helper)).toContain(`The halt ended your background commands (cmd-${helper}).`);
    expect(notices.map((notice) => notice.sessionKey)).not.toContain(finished);
    expect(rowOf(finished)?.haltedAt).toBeUndefined();
  });

  // The deploy check: the subagents tool kept the halt's counts only in its
  // text, and kill-all's text said nothing of the halt at all.
  it.each([
    ["kill all", "all"],
    ["a targeted kill", MANAGER],
  ])("%s reports the halt's counts as fields and names them in its text", async (_kind, target) => {
    backgroundCommand(WORKER);
    const { stopper } = recordingStopper();
    const release = registerSessionStopper(stopper);
    let details: Record<string, unknown>;
    try {
      const tool = createSubagentsTool({ agentSessionKey: MAIN });
      details = (await tool.execute("call-kill", { action: "kill", target })).details as Record<string, unknown>;
    } finally {
      release();
    }
    expect(details).toMatchObject({ action: "kill", wakesRemoved: 2, commandsEnded: 1 });
    expect(details.text).toContain(
      "Removed 2 pending wakes (timers and scheduled tasks) the stopped sessions had set.",
    );
    expect(details.text).toContain("Ended 1 background command the stopped sessions had started.");
    // Arc run 4: each halted session by label, with why and its own wakes.
    expect(details.halted).toEqual([
      { label: MANAGER, why: ["running", "timer"], wakesRemoved: 1 },
      { label: WORKER, why: ["running", "timer", "command"], wakesRemoved: 1 },
      { label: HELPER, why: ["running"], wakesRemoved: 0 },
      { label: HELPER_RUN, why: ["running"], wakesRemoved: 0 },
    ]);
    expect(details.text).toContain(
      `Halted "${MANAGER}" (running, 1 wake removed); "${WORKER}" (running, 1 wake removed, command); "${HELPER}" (running); "${HELPER_RUN}" (running).`,
    );
  });

  // Arc test 3: a manager that stopped a session learned that a new one under
  // the same label takes its position over only by working it out. The kill's
  // text says it to a caller that may take a position over, when it stopped
  // something.
  describe("what a kill tells its manager about replacing what it stopped", () => {
    const replace = "To replace a killed session, start a new one with the same label (teammate action=start)";
    const killWith = async (opts: Parameters<typeof createSubagentsTool>[0], target: string) => {
      const { stopper } = recordingStopper();
      const release = registerSessionStopper(stopper);
      try {
        const result = await createSubagentsTool(opts).execute("call-kill", { action: "kill", target });
        return result.details as { text: string; killed?: number };
      } finally {
        release();
      }
    };
    // The reach of a turn of a run that is not sandboxed: any session below.
    const reaching = { agentSessionKey: MAIN, sandboxed: false, runId: "run-main-turn" };

    it.each([
      ["a targeted kill", MANAGER],
      ["kill all", "all"],
    ])("%s says how to replace it, to a caller that reaches below", async (_kind, target) => {
      expect((await killWith(reaching, target)).text).toContain(replace);
    });

    it("says nothing of it to a caller whose reach is narrowed, whose start would be refused", async () => {
      const result = await killWith({ agentSessionKey: MAIN }, MANAGER);

      expect(result.text).toContain("killed");
      expect(result.text).not.toContain(replace);
    });

    it("says nothing of it when the kill stopped nothing", async () => {
      await killWith(reaching, "all");
      runsTesting.resetActiveEmbeddedRuns();
      const again = await killWith(reaching, "all");

      expect(again).toMatchObject({ killed: 0 });
      expect(again.text).not.toContain(replace);
    });
  });

  // Arc lane F review, finding 1: kill all does not mark or tell every helper
  // the session ever started. One that ended with nothing pending is walked
  // and left as it was.
  it("kill all leaves a helper that ended with nothing pending", async () => {
    const idle = "agent:writer:subagent:a2a-finished-long-ago";
    getChatCatalogDb()
      .prepare(
        `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
         VALUES (?, ?, 'writer', ?, ?, 1, 0, '2026-11-10', '2026-11-10')`,
      )
      .run(idle, `sid-${idle}`, MAIN, MAIN);
    const storePath = String(cfg.session?.store);
    const rows = JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, object>;
    rows[idle] = { sessionId: `sid-${idle}`, updatedAt: 1, spawnedBy: MAIN };
    fs.writeFileSync(storePath, JSON.stringify(rows), "utf-8");

    const { stopper, cancelled, notices } = recordingStopper();
    const release = registerSessionStopper(stopper);
    let result: Awaited<ReturnType<typeof killAllControlledSubagentRuns>>;
    try {
      result = await killAllControlledSubagentRuns({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        runs: listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: MAIN }),
      });
    } finally {
      release();
    }

    expect(new Set(cancelled)).toEqual(new Set([MANAGER, WORKER, HELPER, HELPER_RUN, HARNESS, idle]));
    expect(notices.map((notice) => notice.sessionKey)).not.toContain(idle);
    expect(rowOf(idle)?.haltedAt).toBeUndefined();
    // Each session once, though the stopped runs' subtrees overlap.
    expect(notices).toHaveLength(4);
    expect(result).toMatchObject({ wakesRemoved: 2 });
  });

  // The arc skills review, must-fix 1: kill all is the emergency brake. An
  // idle manager waiting on its own timer, with nothing running below it, was
  // missed, and its timer woke it later: run 1's failure again.
  it("kill all halts an idle manager waiting on its own timer", async () => {
    const waiting = "agent:writer:subagent:a2a-waiting-on-its-timer";
    getChatCatalogDb()
      .prepare(
        `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
         VALUES (?, ?, 'writer', ?, ?, 1, 0, '2026-11-10', '2026-11-10')`,
      )
      .run(waiting, `sid-${waiting}`, MAIN, MAIN);
    const storePath = String(cfg.session?.store);
    const rows = JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, object>;
    rows[waiting] = { sessionId: `sid-${waiting}`, updatedAt: 1, spawnedBy: MAIN, status: "done" };
    fs.writeFileSync(storePath, JSON.stringify(rows), "utf-8");

    const { stopper, wakesOf, notices } = recordingStopper();
    wakesOf.set(waiting, ["timer-waiting"]);
    const release = registerSessionStopper(stopper);
    let result: Awaited<ReturnType<typeof killAllControlledSubagentRuns>>;
    try {
      result = await killAllControlledSubagentRuns({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        runs: listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: MAIN }),
      });
    } finally {
      release();
    }

    expect(wakesOf.has(waiting)).toBe(false);
    expect(rowOf(waiting)).toMatchObject({ status: "done", haltedAt: expect.any(Number), haltedBy: MAIN });
    // The result names it, and says the removed wake was its own (arc run 4).
    expect("halted" in result ? result.halted : undefined).toContainEqual({
      label: waiting,
      why: ["timer"],
      wakesRemoved: 1,
    });
    expect(notices.map((notice) => notice.sessionKey)).toContain(waiting);
    expect(result).toMatchObject({ wakesRemoved: 3 });
    // Outside the branch, nothing is touched.
    expect(wakesOf.get(OUTSIDER)).toEqual(["timer-outsider"]);
    expect(wakesOf.get(MAIN)).toEqual(["timer-main"]);
  });

  // Re-check of the lane F review, finding 1(b): an idle manager above a
  // worker kill-all stopped was left awake, and its timer woke it, as arc
  // run 1's notes-lead would have been had the operator typed "/kill all".
  it("kill all halts the idle manager above a worker it stopped", async () => {
    // The manager's own run ended long ago; its worker is still running.
    markSubagentRunTerminated({ runId: `run-${MANAGER}`, reason: "ended earlier" });
    runsTesting.resetActiveEmbeddedRuns();
    for (const key of Object.keys(STORE).filter((key) => key !== MANAGER)) {
      setActiveEmbeddedRun(`sid-${key}`, handleFor(key), key, "main");
    }

    const { stopper, cancelled, notices } = recordingStopper();
    const release = registerSessionStopper(stopper);
    try {
      await killAllControlledSubagentRuns({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        runs: listControlledSubagentRunsAndSessions({ cfg, controllerSessionKey: MAIN }),
      });
    } finally {
      release();
    }

    expect(aborts.get(MANAGER)).toBeUndefined();
    expect(aborts.get(WORKER)).toBe(1);
    expect(cancelled).toContain(MANAGER);
    expect(notices.map((notice) => notice.sessionKey)).toContain(MANAGER);
  });

  // Hostile: the stop keeps only its own branch stopped.
  it("leaves the wakes of the manager above and of a session outside the branch", async () => {
    const { stopper, wakesOf, cancelled, notices } = recordingStopper();
    const release = registerSessionStopper(stopper);
    try {
      await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: managerRun(),
      });
    } finally {
      release();
    }

    for (const key of [MAIN, OUTSIDER, OTHER_ROOT]) {
      expect(cancelled, key).not.toContain(key);
      expect(
        notices.map((notice) => notice.sessionKey),
        key,
      ).not.toContain(key);
    }
    expect(wakesOf.get(MAIN)).toEqual(["timer-main"]);
    expect(wakesOf.get(OUTSIDER)).toEqual(["timer-outsider"]);
  });

  it("refused, halts nothing", async () => {
    const { stopper, cancelled, notices } = recordingStopper();
    const release = registerSessionStopper(stopper);
    try {
      // A sibling tree's session is not below MAIN's helper.
      const result = await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: HELPER, reach: "descendants" }),
        entry: managerRun(),
      });
      expect(result.status).toBe("forbidden");
    } finally {
      release();
    }
    expect(cancelled).toEqual([]);
    expect(notices).toEqual([]);
  });

  // The operator's own Stop (chat.abort) is unchanged: it stops the run and
  // nothing more, no wakes removed and no notice.
  it("is not what the operator's Stop does", () => {
    const helperCommand = backgroundCommand(HELPER);
    const { stopper, cancelled, notices } = recordingStopper();
    const release = registerSessionStopper(stopper);
    const turn = new AbortController();
    try {
      const stopped = abortChatRunsForSessionKey(
        {
          chatAbortControllers: new Map([
            [
              "run-op",
              {
                controller: turn,
                sessionId: `sid-${HELPER}`,
                sessionKey: HELPER,
                startedAtMs: 1,
                expiresAtMs: Number.MAX_SAFE_INTEGER,
              },
            ],
          ]),
          chatRunBuffers: new Map(),
          chatDeltaSentAt: new Map(),
          chatDeltaLastBroadcastLen: new Map(),
          chatAbortedRuns: new Map(),
          removeChatRun: () => undefined,
          agentRunSeq: new Map(),
          broadcast: () => {},
          nodeSendToSession: () => {},
        },
        { sessionKey: HELPER, stopReason: "rpc", abortReason: "user_stop" },
      );
      expect(stopped.runIds).toEqual(["run-op"]);
    } finally {
      release();
    }
    expect(readAbortReason(turn.signal.reason)).toBe("user_stop");
    expect(cancelled).toEqual([]);
    expect(notices).toEqual([]);
    // A dev server left running on purpose survives the operator's Stop.
    expect(helperCommand).not.toHaveBeenCalled();
    expect(rowOf(HELPER)?.haltedAt).toBeUndefined();
  });
});

// Arc run 2 on mai: an idle manager halted read `done` with abortedLastRun
// false, and the tree showed it as done; only its notice said it was halted.
// A halt is recorded beside the status, which still says how the last run
// ended, so a worker that had finished cleanly is not called killed.
describe("a halt is on the row and in the tree", () => {
  const FINISHED = "agent:writer:subagent:a2a-finished-worker";

  function seedFinishedWorkerUnderManager() {
    getChatCatalogDb()
      .prepare(
        `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
         VALUES (?, ?, 'writer', ?, ?, 2, 0, '2026-11-10', '2026-11-10')`,
      )
      .run(FINISHED, `sid-${FINISHED}`, MANAGER, MAIN);
    const storePath = String(cfg.session?.store);
    const rows = JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, object>;
    rows[FINISHED] = { sessionId: `sid-${FINISHED}`, updatedAt: 1, spawnedBy: MANAGER, status: "done" };
    fs.writeFileSync(storePath, JSON.stringify(rows), "utf-8");
  }

  async function haltManagerBranch(wakesOf: Record<string, string[]> = {}) {
    const release = registerSessionStopper({
      stopRuns: () => [],
      cancelHarnessTurn: () => false,
      quiet: async (sessionKey) => ({ wakes: wakesOf[sessionKey] ?? [], queuedInputs: 0 }),
      recordStop: async () => {},
    });
    try {
      // The manager is idle: its own run has ended, so there is no run to stop.
      await killControlledSubagentRun({
        cfg,
        controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
        entry: { ...managerRun(), endedAt: 1 },
      });
    } finally {
      release();
    }
  }

  const treeLine = (key: string) =>
    renderSubagentTreeView(buildSubagentTreeView({ sessionKey: MAIN, below: 3 }))
      .split("\n")
      .find((line) => line.includes(key)) ?? "";

  it("an idle manager that was halted reads halted, by its stopper", async () => {
    await haltManagerBranch();
    expect(rowOf(MANAGER)).toMatchObject({ haltedAt: expect.any(Number), haltedBy: MAIN });
    expect(treeLine(MANAGER)).toMatch(/, halted\] /);
  });

  // Arc run 3 on mai: a halt marked the sessions of an earlier run that had
  // long finished, and they read "halted" in the tree for good. One the stop
  // did not reach, with nothing pending, keeps its plain status.
  it("a worker that had finished with nothing pending keeps `done` and is not halted", async () => {
    seedFinishedWorkerUnderManager();
    await haltManagerBranch();
    expect(rowOf(FINISHED)?.haltedAt).toBeUndefined();
    expect(treeLine(FINISHED)).toContain("[subagent, done]");
  });

  it("a finished worker whose own timer the halt removed keeps `done` and is halted beside it", async () => {
    seedFinishedWorkerUnderManager();
    await haltManagerBranch({ [FINISHED]: ["timer-finished"] });
    expect(rowOf(FINISHED)).toMatchObject({ status: "done", haltedAt: expect.any(Number), haltedBy: MAIN });
    expect(treeLine(FINISHED)).toContain("[subagent, done, halted]");
  });

  it("a session outside the branch is not halted, and its tree line is as it was", async () => {
    await haltManagerBranch();
    expect(rowOf(OUTSIDER)?.haltedAt).toBeUndefined();
    expect(rowOf(MAIN)?.haltedAt).toBeUndefined();
  });

  // A harness session's endpoint key would go on working for its harness
  // through a halt. The halt ends them, for every session it walked, the
  // finished one it left as `done` included.
  it("ends the seat keys of every session it walked, and of none outside the branch", async () => {
    seedFinishedWorkerUnderManager();
    const keyOf = new Map<string, string>();
    for (const [index, key] of [MANAGER, FINISHED, OUTSIDER, MAIN].entries()) {
      const keyId = mintApiKeyId();
      createApiKey({ id: keyId, name: `seat ${index}`, scopes: ["completions"], expiresAt: Date.now() + 60_000 });
      await insertSeatKeyRow({
        keyId,
        claimId: `harness-session:${key}`,
        resource: "harness:claude",
        sessionKey: key,
        agentId: "main",
        projectId: "project-a",
        vaultItemId: "",
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      });
      keyOf.set(key, keyId);
    }
    await haltManagerBranch();
    for (const key of [MANAGER, FINISHED]) {
      expect(readSeatKeyRow(keyOf.get(key) ?? "")?.endReason, key).toBe("halted");
      expect(listApiKeys().find((record) => record.id === keyOf.get(key))?.revokedAt, key).not.toBeNull();
    }
    for (const key of [OUTSIDER, MAIN]) {
      expect(readSeatKeyRow(keyOf.get(key) ?? "")?.endedAt, key).toBeUndefined();
    }
  });
});

// The replacement lane, 2026-11-17: a kill of a worker that had finished its
// turn with nothing pending left it idle, so the start by its label that the
// kill's result suggested was refused. A kill ends the session it names, idle
// or not, and the take-over by label treats it as ended.
describe("a killed session is ended, so its label can be taken over", () => {
  const replaceWorker = () =>
    planLabelTakeover({
      cfg,
      label: "w",
      newSessionKey: "agent:main:subagent:worker-replacement",
      callerSessionKey: MANAGER,
      reach: "descendants",
    });
  const killWorker = () =>
    killControlledSubagentRun({
      cfg,
      controller: resolveSubagentController({ cfg, agentSessionKey: MANAGER, reach: "descendants" }),
      entry: getSubagentRunByChildSessionKey(WORKER) as SubagentRunRecord,
    });

  /** The worker and everything below it finished their turns, with nothing pending. */
  function settleWorkerBranch() {
    runsTesting.resetActiveEmbeddedRuns();
    for (const key of [WORKER, HELPER_RUN]) {
      markSubagentRunTerminated({ runId: `run-${key}`, childSessionKey: key, reason: "ended earlier" });
    }
  }

  beforeEach(async () => {
    await SessionStore.update(String(cfg.session?.store), WORKER, async () => ({ label: "w" }));
  });

  it("takes over an idle worker once it is killed", async () => {
    settleWorkerBranch();
    const result = await killWorker();

    expect(result).toMatchObject({ status: "done", halted: [{ label: "w", why: ["idle"] }] });
    expect(result.text).toContain('had no turn running. Halted "w" (idle).');
    expect(result.text).toContain("To replace a killed session, start a new one with the same label");
    expect(rowOf(WORKER)).toMatchObject({ haltedAt: expect.any(Number), haltedBy: MANAGER });
    expect(await replaceWorker()).toMatchObject({
      kind: "planned",
      mode: "take-over",
      holderKey: WORKER,
      endedAs: "halted",
    });
  });

  it("takes over a running worker once it is killed", async () => {
    const result = await killWorker();
    expect(result.status).toBe("ok");
    expect(aborts.get(WORKER)).toBe(1);
    // The stand-in run lets go once aborted, as a real one does.
    runsTesting.resetActiveEmbeddedRuns();

    expect(await replaceWorker()).toMatchObject({ kind: "planned", mode: "take-over", holderKey: WORKER });
  });

  // Its registry run ended and a message woke it: the kill cuts that turn, as
  // the cascade does below, rather than halting a session whose turn runs on.
  it("cuts and takes over a worker whose registry run ended and a message woke it", async () => {
    const worker = getSubagentRunByChildSessionKey(WORKER) as SubagentRunRecord;
    worker.endedAt = 2;
    worker.outcome = { status: "ok" };

    const result = await killWorker();
    expect(result.status).toBe("ok");
    expect(aborts.get(WORKER)).toBe(1);
    expect(rowOf(WORKER)).toMatchObject({ abortedLastRun: true, haltedAt: expect.any(Number) });
    runsTesting.resetActiveEmbeddedRuns();

    expect(await replaceWorker()).toMatchObject({ kind: "planned", mode: "take-over", holderKey: WORKER });
  });

  it("takes over an idle worker the operator's admin kill ended", async () => {
    settleWorkerBranch();
    expect(await killSubagentRunAdmin({ cfg, sessionKey: WORKER })).toMatchObject({ found: true, killed: false });

    expect(rowOf(WORKER)).toMatchObject({ haltedAt: expect.any(Number), haltedBy: "operator" });
    expect(await replaceWorker()).toMatchObject({ kind: "planned", mode: "take-over", holderKey: WORKER });
  });

  it("keeps the label of a killed worker while a turn of it is on its way, and passes it once that is gone", async () => {
    settleWorkerBranch();
    await killWorker();
    const turn = handOverSessionTurn({ sessionKey: WORKER, runId: "run-next" });
    turn.accepted();
    try {
      const plan = await replaceWorker();
      expect(plan).toMatchObject({ kind: "refused", holderKey: WORKER });
      expect((plan as { message: string }).message).toContain("a turn of it is still ending or starting");
    } finally {
      turn.end();
    }
    expect(await replaceWorker()).toMatchObject({ kind: "planned", mode: "take-over", holderKey: WORKER });
  });

  it("keeps the label of a worker whose turn was cut while it is being prepared, and passes it once that turn waits", async () => {
    settleWorkerBranch();
    configureTurnBudget({ budget: 1 });
    const releaseBusy = await acquireTurnSlot({ class: "interactive", sessionKey: OTHER_ROOT });
    const controller = new AbortController();
    const turn = handOverSessionTurn({ sessionKey: WORKER, runId: "run-next" });
    turn.accepted();
    const release = registerSessionStopper({
      stopRuns: ({ sessionKey }) => {
        if (sessionKey !== WORKER) {
          return [];
        }
        // What `abortChatRunById` does to the run it stops.
        controller.abort();
        markHandedOverTurnCut(WORKER, "run-next");
        return ["run-next"];
      },
      cancelHarnessTurn: () => false,
      quiet: async () => ({ wakes: [], queuedInputs: 0 }),
      recordStop: async () => {},
    });
    let waiting: Promise<() => void> | undefined;
    try {
      expect(await replaceWorker()).toMatchObject({ kind: "refused", holderKey: WORKER });
      const killed = await killWorker();
      expect(killed.status).toBe("ok");
      expect(killed).not.toHaveProperty("stillStarting");
      // It may still write the row it read before the stop, the label included.
      expect(await replaceWorker()).toMatchObject({ kind: "refused", holderKey: WORKER });

      const stopSignal = controller.signal;
      waiting = acquireTurnSlot({ class: "background", sessionKey: WORKER, runId: "run-next", stopSignal });
      expect(isSessionWaitingInTurnBudget(WORKER)).toBe(true);
      expect(await replaceWorker()).toMatchObject({ kind: "planned", mode: "take-over", holderKey: WORKER });
    } finally {
      release();
      turn.end();
      releaseBusy();
      (await waiting)?.();
      resetTurnBudgetForTests();
    }
  });

  it("still refuses an idle worker nobody killed: it holds its position", async () => {
    settleWorkerBranch();

    const plan = await replaceWorker();
    expect(plan).toMatchObject({ kind: "refused", holderKey: WORKER });
    expect((plan as { message: string }).message).toContain("is idle, not stopped");
    expect((plan as { message: string }).message).toContain("kill it (oc_subagents action=kill, with alone: true");
    expect(rowOf(WORKER)?.haltedAt).toBeUndefined();
  });
});

// Skills run B on mai (2026-11-17): replacing a manager whose workers were to
// carry on took four calls (move the workers up, kill the manager, start the
// replacement, move them back), because a kill halted the whole branch. A kill
// `alone` halts the session it names and nothing below it, so its label's
// take-over finds it ended and brings its running reports under the new one.
describe("a kill alone halts only the session it names", () => {
  const killManagerAlone = () =>
    killControlledSubagentRun({
      cfg,
      controller: resolveSubagentController({ cfg, agentSessionKey: MAIN, reach: "descendants" }),
      entry: managerRun(),
      alone: true,
    });

  function noticeStopper() {
    const notices: Array<{ sessionKey: string; text: string }> = [];
    const quieted: string[] = [];
    const stopper: SessionStopper = {
      stopRuns: () => [],
      cancelHarnessTurn: () => false,
      quiet: async (sessionKey) => {
        quieted.push(sessionKey);
        return { wakes: [], queuedInputs: 0 };
      },
      recordStop: async (notice) => {
        notices.push(notice);
      },
    };
    return { stopper, notices, quieted };
  }

  beforeEach(async () => {
    await SessionStore.update(String(cfg.session?.store), MANAGER, async () => ({ label: "lead" }));
  });

  it("cuts and halts the manager, and stops, halts and quiets nothing below it", async () => {
    const { stopper, notices, quieted } = noticeStopper();
    const release = registerSessionStopper(stopper);
    let result: Awaited<ReturnType<typeof killManagerAlone>>;
    try {
      result = await killManagerAlone();
    } finally {
      release();
    }

    expect(result).toMatchObject({ status: "ok", cascadeKilled: 0, halted: [{ label: "lead", why: ["running"] }] });
    expect(aborts.get(MANAGER)).toBe(1);
    for (const key of [WORKER, HELPER, HELPER_RUN, HARNESS]) {
      expect(aborts.get(key), key).toBeUndefined();
      expect(rowOf(key)?.haltedAt, key).toBeUndefined();
    }
    expect(getSubagentRunByChildSessionKey(WORKER)?.endedAt).toBeUndefined();
    expect(rowOf(MANAGER)).toMatchObject({ haltedAt: expect.any(Number), haltedBy: MAIN });
    expect(quieted).toEqual([MANAGER]);
    expect(notices.map((notice) => notice.sessionKey)).toEqual([MANAGER]);
    expect(notices[0]?.text).toContain("stopped this session alone");
    expect(notices[0]?.text).toContain("the sessions below it carry on");
    expect(notices[0]?.text).not.toContain("everything below it");
    expect(result.text).toMatch(/^killed .+ alone\. Halted "lead" \(running\)\./);
    expect(result.text).toContain("The sessions below it carry on and still report to it.");
    expect(result.text).toContain("Start its replacement now, with the same label");
    expect(result.text).toContain("the sessions below it come under the new one");
  });

  it("is what the tool's alone does: the worker below keeps its run", async () => {
    const result = await createSubagentsTool({ agentSessionKey: MAIN, sandboxed: false, runId: "run-main" }).execute(
      "call-kill-alone",
      { action: "kill", target: MANAGER, alone: true },
    );

    expect(result.details).toMatchObject({ status: "ok", action: "kill", cascadeKilled: 0 });
    expect(aborts.get(MANAGER)).toBe(1);
    expect(aborts.get(WORKER)).toBeUndefined();
    expect(rowOf(WORKER)?.haltedAt).toBeUndefined();
    expect(rowOf(MANAGER)?.haltedAt).toEqual(expect.any(Number));
  });

  it("halts an idle manager alone, so a start by its label takes it over while its worker runs on", async () => {
    // The manager finished its turn; its worker is still working.
    runsTesting.resetActiveEmbeddedRuns();
    setActiveEmbeddedRun(`sid-${WORKER}`, handleFor(WORKER), WORKER, "main");
    markSubagentRunTerminated({ runId: `run-${MANAGER}`, childSessionKey: MANAGER, reason: "ended earlier" });

    const result = await killManagerAlone();

    expect(result).toMatchObject({ status: "done", halted: [{ label: "lead", why: ["idle"] }] });
    expect(aborts.get(WORKER)).toBeUndefined();
    expect(rowOf(WORKER)?.haltedAt).toBeUndefined();
    expect(
      await planLabelTakeover({
        cfg,
        label: "lead",
        newSessionKey: "agent:main:subagent:lead-replacement",
        callerSessionKey: MAIN,
        reach: "descendants",
      }),
    ).toMatchObject({ kind: "planned", mode: "take-over", holderKey: MANAGER, endedAs: "halted" });
  });

  it("is refused with target all, and stops nothing", async () => {
    const result = await createSubagentsTool({ agentSessionKey: MAIN, sandboxed: false, runId: "run-main" }).execute(
      "call-kill-alone-all",
      { action: "kill", target: "all", alone: true },
    );

    expect(result.details).toMatchObject({ status: "error", action: "kill" });
    expect((result.details as { error: string }).error).toContain("name that session as target");
    expect(aborts.size).toBe(0);
  });
});
