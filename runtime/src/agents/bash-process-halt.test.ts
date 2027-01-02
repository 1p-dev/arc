import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { getProcessStartTime } from "../shared/pid-alive.js";
import { markBackgroundCommandsOfSession, type EndBackgroundCommandsDeps } from "./bash-process-halt.js";
import {
  addSession,
  getFinishedSession,
  getSession,
  markExited,
  resetProcessRegistryForTests,
  type ProcessSession,
} from "./bash-process-registry.js";
import { resetExecWakeBudgetsForTests } from "./bash-tools.exec-runtime.js";
import {
  deferExecWake,
  EXEC_WAKE_KIND,
  execWakeIdempotencyKey,
  flushExecWakeSummaryForTests,
  forgetExecExitWakeOf,
  isExecWakeIdTaken,
  registerExecExitWake,
} from "./bash-tools.exec-wake.js";
import { createExecTool } from "./bash-tools.exec.js";
import {
  getDurableWake,
  registerDurableWake,
  resetDurableWakeLedgerForTests,
  setDurableWakeLedgerPathForTests,
} from "./durable-wake-ledger.js";

const delivered = vi.hoisted(() => [] as Array<{ sessionKey: string; idempotencyKey: string }>);

// Its only export, stood in for whole: loading the original from the factory
// pulls exec in through the session-input runtime before the stand-in exists.
vi.mock("./session-input/system-delivery.js", () => ({
  deliverSystemSessionInput: vi.fn(async (params: { sessionKey: string; idempotencyKey: string }) => {
    delivered.push({ sessionKey: params.sessionKey, idempotencyKey: params.idempotencyKey });
    return { status: "queued" };
  }),
  cancelSystemSessionInput: vi.fn(async () => ({ cancelled: false as const, reason: "missing" as const })),
}));

// These tests are about the halt, not the exec memory guard. Exec admission
// reads the host's available memory and refuses a command that does not fit,
// with status "failed" and before anything starts. A loaded CI host does that:
// the v4.0.34 battery's runtime-agents 2/3 lost five tests to it, 5 ms each.
// Admission is stood in for (test/helpers/exec-admission.ts), so the commands
// run unguarded, as they do on a machine with no cgroup.
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

// Run commands outside a systemd transient scope so the detached-daemon case
// exercises process-group cancellation on hosts with systemd user scopes.
vi.mock("../infra/exec-systemd-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/exec-systemd-scope.js")>()),
  probeExecSystemdScopeAvailability: () => ({
    available: false as const,
    reason: "disabled-in-unit-test",
    warnOnSkip: false,
  }),
}));

/**
 * A manager's halt ends the background commands of the sessions it halts
 * (Frank, 2026-11-10). Real commands, the real registry, supervisor, exit
 * notice and wake ledger; only the delivery into a chat is stood in for. The
 * sessions are not subagents, whose commands report no exit at all, so the
 * notice and its saved record are armed.
 */

const HALTED = "agent:main:dashboard:halted-worker";
const OTHER = "agent:main:dashboard:other-chat";
const HALT = { haltedAt: Date.UTC(2026, 10, 10, 9, 0, 0), haltedBy: "agent:main:subagent:lead" };
const HOLD = 'node -e "setTimeout(() => {}, 30000)"';

let dir = "";
const strays: number[] = [];
const started: string[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-halt-commands-"));
  setDurableWakeLedgerPathForTests(path.join(dir, "wakes.json"));
  delivered.length = 0;
  resetExecWakeBudgetsForTests();
});

afterEach(() => {
  for (const id of started.splice(0)) {
    const pid = getSession(id)?.pid;
    if (pid) {
      killQuietly(-pid);
    }
  }
  for (const pid of strays.splice(0)) {
    killQuietly(pid);
  }
  resetProcessRegistryForTests();
  resetDurableWakeLedgerForTests();
  setDurableWakeLedgerPathForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

function killQuietly(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function startInBackground(sessionKey: string, command: string): Promise<ProcessSession> {
  const tool = createExecTool({ security: "full", ask: "off", sessionKey });
  const result = await tool.execute("call", { command, background: true });
  expect(result.details.status).toBe("running");
  const id = (result.details as { sessionId: string }).sessionId;
  started.push(id);
  const session = getSession(id);
  if (!session) {
    throw new Error(`no running session ${id}`);
  }
  return session;
}

async function readPid(file: string): Promise<number> {
  await expect.poll(() => fs.existsSync(file) && fs.readFileSync(file, "utf-8").trim() !== "").toBe(true);
  const pid = Number(fs.readFileSync(file, "utf-8").trim());
  strays.push(pid);
  return pid;
}

/** Mark a session's commands and end them, as a halt does. */
const endCommands = (sessionKey: string, halt = HALT, deps?: EndBackgroundCommandsDeps) =>
  markBackgroundCommandsOfSession(sessionKey, halt, deps).end();

async function finished(id: string) {
  await expect.poll(() => Boolean(getFinishedSession(id)), { timeout: 5_000, interval: 20 }).toBe(true);
  return getFinishedSession(id);
}

/** A run with no local process, ended through its owner's kill (a paired computer). */
function remoteRun(id: string, remoteKill: ProcessSession["remoteKill"]): ProcessSession {
  const session: ProcessSession = {
    id,
    command: "npm run crawl",
    sessionKey: HALTED,
    notifyOnExit: true,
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
  };
  addSession(session);
  registerExecExitWake(session);
  return session;
}

describe("a halt and the background commands of the sessions it halts", () => {
  it("each background command records the chat whose exec started it", async () => {
    const session = await startInBackground(HALTED, HOLD);
    expect(session.sessionKey).toBe(HALTED);
    expect(session.backgrounded).toBe(true);
  });

  // Review finding 10: the shell's pid alone does not show the group died.
  it("ends the halted session's commands, a child in the process group included, and leaves another chat's", async () => {
    const childFile = path.join(dir, "child.pid");
    const halted = await startInBackground(HALTED, `sleep 30 & echo $! > ${childFile}; wait`);
    const other = await startInBackground(OTHER, HOLD);
    const child = await readPid(childFile);
    expect(isAlive(child)).toBe(true);

    const report = await endCommands(HALTED);

    expect(report).toEqual({ ended: [halted.id], notEnded: [] });
    const record = await finished(halted.id);
    expect(record).toMatchObject({ status: "killed", exitFailure: { kind: "branch-halt" } });
    expect(record?.exitFailure?.reason).toContain(`halted by ${HALT.haltedBy}`);
    await expect.poll(() => isAlive(child), { timeout: 5_000, interval: 20 }).toBe(false);
    expect(getSession(other.id)?.exited).toBe(false);
  });

  // Its exit wakes no one, and its saved record goes at the halt, not when
  // the run settles (review finding 2).
  it("suppresses the exit notice of a command it ended and drops its record at once", async () => {
    const session = await startInBackground(HALTED, HOLD);
    expect(getDurableWake(execWakeIdempotencyKey(session.id))).toBeDefined();

    const marked = markBackgroundCommandsOfSession(HALTED, HALT);
    expect(getDurableWake(execWakeIdempotencyKey(session.id))).toBeUndefined();
    await marked.end();
    await finished(session.id);
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Only this command's notice: an earlier test's cleanup may still be landing.
    expect(delivered.filter((entry) => entry.idempotencyKey === execWakeIdempotencyKey(session.id))).toEqual([]);
  });

  // The control: the same notice is delivered for a command that ends itself.
  it("still delivers the exit notice of a command that ends by itself", async () => {
    const session = await startInBackground(HALTED, 'node -e "setTimeout(() => console.log(42), 50)"');
    await finished(session.id);
    const own = () => delivered.filter((entry) => entry.idempotencyKey === execWakeIdempotencyKey(session.id));
    await expect.poll(() => own().length, { timeout: 5_000, interval: 20 }).toBe(1);
    expect(own()[0]).toMatchObject({ sessionKey: HALTED });
  });

  // Review finding 1, case B: a daemon that left the group keeps the run's
  // output open, so the run never settles. It is not counted, its record does
  // not outlive the halt, and a second halt never signals the dead shell's pid.
  it("reports a command whose daemon left its process group as not ended, and never signals it twice", async () => {
    const daemonFile = path.join(dir, "daemon.pid");
    // The daemon writes its own pid once setsid has moved it: a pid the shell
    // wrote with `$!` could be read before that, and the halt then ended the
    // daemon with the group (failed 1 in 3 alone on the NAS runner).
    const session = await startInBackground(
      HALTED,
      `(setsid sh -c 'echo $$ > ${daemonFile}; exec sleep 30' &); sleep 30`,
    );
    const daemon = await readPid(daemonFile);
    const supervisor = getProcessSupervisor();
    const cancel = vi.fn((runId: string) => supervisor.cancel(runId, "manual-cancel"));
    const deps = { supervisor: { cancel, getRecord: (runId: string) => supervisor.getRecord(runId) }, confirmMs: 600 };

    const first = await endCommands(HALTED, HALT, deps);
    expect(first).toEqual({ ended: [], notEnded: [session.id] });
    expect(isAlive(daemon)).toBe(true);
    expect(getDurableWake(execWakeIdempotencyKey(session.id))).toBeUndefined();

    const second = await endCommands(HALTED, { ...HALT, haltedBy: "agent:main:main" }, deps);
    expect(second).toEqual({ ended: [], notEnded: [session.id] });
    expect(cancel).toHaveBeenCalledOnce();
    // Who halted it is not rewritten.
    expect(session.endedByHalt?.haltedBy).toBe(HALT.haltedBy);
  });

  // Review finding 1, case A: the paired computer is offline. The command is
  // not counted, its mark is cleared so its real exit still reaches the chat,
  // and its record stays.
  it("does not count a paired-computer command whose kill fails, and lets its real exit through", async () => {
    const session = remoteRun(
      "remote-offline",
      vi.fn(async () => {
        throw new Error("node not connected");
      }),
    );

    expect(await endCommands(HALTED)).toEqual({ ended: [], notEnded: ["remote-offline"] });
    expect(session.endedByHalt).toBeUndefined();
    expect(getDurableWake(execWakeIdempotencyKey(session.id))).toBeDefined();
    markExited(session, 0, null, "completed");
    expect(getFinishedSession(session.id)).toMatchObject({ status: "completed" });
  });

  it("counts a paired-computer command once its kill answers, and drops its record", async () => {
    const session = remoteRun(
      "remote-online",
      vi.fn(async () => ({ ok: true })),
    );

    expect(await endCommands(HALTED)).toEqual({ ended: ["remote-online"], notEnded: [] });
    expect(getFinishedSession(session.id)).toMatchObject({ status: "killed", exitFailure: { kind: "branch-halt" } });
    expect(getDurableWake(execWakeIdempotencyKey(session.id))).toBeUndefined();
  });

  // Review finding 9: a run that finished by itself as the halt landed keeps
  // its own exit; one the kill ended is the halt's.
  it("records a natural exit as finished and a killed one as the halt's", () => {
    const natural = remoteRun(
      "natural-exit",
      vi.fn(async () => ({ ok: true })),
    );
    natural.endedByHalt = { ...HALT };
    markExited(natural, 0, null, "completed");
    expect(getFinishedSession("natural-exit")).toMatchObject({ status: "completed", exitCode: 0 });

    const cancelled = remoteRun(
      "cancelled-exit",
      vi.fn(async () => ({ ok: true })),
    );
    cancelled.endedByHalt = { ...HALT };
    markExited(cancelled, null, null, "failed", { kind: "manual-cancel", reason: "Command cancelled" });
    expect(getFinishedSession("cancelled-exit")).toMatchObject({
      status: "killed",
      exitFailure: { kind: "branch-halt" },
    });
  });

  // Review finding 7: a command from before a gateway restart is known only
  // by its saved record. A proven pid is ended; every such record of the
  // halted chat is dropped, so its exit is never replayed into it.
  it("ends a proven command from before a restart and drops the halted chat's records", async () => {
    const proven = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const unproven = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    for (const child of [proven, unproven]) {
      child.unref();
      strays.push(child.pid ?? 0);
    }
    const record = (processId: string, pid: number, proof: "proc" | "registration") =>
      registerDurableWake({
        kind: EXEC_WAKE_KIND,
        idempotencyKey: execWakeIdempotencyKey(processId),
        sessionKey: HALTED,
        agentId: "main",
        createdAt: Date.now(),
        payload: {
          processId,
          pid,
          pidStartTime: proof === "proc" ? (getProcessStartTime(pid) ?? 0) : Date.now(),
          pidStartTimeSource: proof,
          command: "sleep 30",
          startedAt: Date.now(),
          notifyOnExit: true,
        },
      });
    record("before-restart", proven.pid ?? 0, "proc");
    record("unprovable", unproven.pid ?? 0, "registration");

    const report = await endCommands(HALTED);

    // One it cannot prove is still running, and the halt says so (re-check, N4).
    expect(report).toEqual({ ended: ["before-restart"], notEnded: ["unprovable"] });
    // Our own child here, so it lingers as a zombie until reaped: read its end.
    await expect.poll(() => proven.signalCode !== null, { timeout: 5_000, interval: 20 }).toBe(true);
    // A pid it cannot prove is never signalled.
    expect(isAlive(unproven.pid ?? 0)).toBe(true);
    expect(getDurableWake(execWakeIdempotencyKey("before-restart"))).toBeUndefined();
    expect(getDurableWake(execWakeIdempotencyKey("unprovable"))).toBeUndefined();
  });

  // Review finding 11: an id a kept record holds is not taken again, and the
  // halt drops only the record its own chat registered.
  it("never takes, or drops, another chat's record under the same id", () => {
    registerDurableWake({
      kind: EXEC_WAKE_KIND,
      idempotencyKey: execWakeIdempotencyKey("shared-slug"),
      sessionKey: OTHER,
      agentId: "main",
      createdAt: Date.now(),
      payload: { processId: "shared-slug", command: "make", startedAt: 1, notifyOnExit: true },
    });
    expect(isExecWakeIdTaken("shared-slug")).toBe(true);
    forgetExecExitWakeOf({ id: "shared-slug", sessionKey: HALTED });
    expect(getDurableWake(execWakeIdempotencyKey("shared-slug"))).toBeDefined();
  });

  // Re-check, N3: a kill that answers after the halt's bound still ends the
  // command. Until it answers the mark stays, so the end it causes wakes no
  // one, and the record is settled from the real answer.
  it("keeps the mark on a paired-computer kill slower than the bound, and settles it from the answer", async () => {
    let answer: (outcome: { ok: boolean }) => void = () => {};
    const session = remoteRun(
      "remote-slow",
      vi.fn(() => new Promise<{ ok: boolean }>((resolve) => (answer = resolve))),
    );

    expect(await endCommands(HALTED, HALT, { confirmMs: 50 })).toEqual({ ended: [], notEnded: ["remote-slow"] });
    expect(session.endedByHalt).toEqual(HALT);
    answer({ ok: true });
    await expect.poll(() => getFinishedSession("remote-slow")?.status).toBe("killed");
    expect(getDurableWake(execWakeIdempotencyKey("remote-slow"))).toBeUndefined();
    // Re-check, N6: the computer's own report of the end, after the kill
    // answered, does not turn the halt's record into a failure.
    markExited(session, 1, null, "failed");
    expect(getFinishedSession("remote-slow")).toMatchObject({ status: "killed", exitFailure: { kind: "branch-halt" } });
  });

  // Re-check, N5: a command that finished by itself as the halt marked it is
  // not reported as one the halt ended.
  it("does not count a command that finished by itself as the halt marked it", async () => {
    const session = remoteRun("finished-anyway", undefined);
    let state = "running";
    const report = await endCommands(HALTED, HALT, {
      supervisor: {
        getRecord: () => ({ state }) as ReturnType<ReturnType<typeof getProcessSupervisor>["getRecord"]>,
        // It exits 0 on its own just as the cancel arrives.
        cancel: () => {
          markExited(session, 0, null, "completed");
          state = "exited";
        },
      },
    });
    expect(report).toEqual({ ended: [], notEnded: [] });
    expect(getFinishedSession("finished-anyway")).toMatchObject({ status: "completed" });
  });

  // Re-check, N1: each kill reads the whole process table, so a big halt
  // sends them one per turn of the event loop, not all in one.
  it("sends nothing while marking, and one kill per turn of the event loop", async () => {
    for (const id of ["one", "two", "three"]) {
      remoteRun(id, undefined);
    }
    const cancel = vi.fn();
    const marked = markBackgroundCommandsOfSession(HALTED, HALT, {
      supervisor: {
        getRecord: () => ({ state: "running" }) as ReturnType<ReturnType<typeof getProcessSupervisor>["getRecord"]>,
        cancel,
      },
      confirmMs: 50,
    });
    expect(marked.marked).toBe(3);
    const ending = marked.end();
    expect(cancel).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(cancel).toHaveBeenCalledTimes(1);
    await ending;
    expect(cancel).toHaveBeenCalledTimes(3);
  });

  // Re-check, N7: exits the chat's wake budget held back for one summary are
  // not delivered into it after the halt. Re-check 2: only when the halt marks
  // the session halted; marking its commands alone leaves them.
  it("drops the exits owed to a halted chat, and only once it is halted", async () => {
    const deliver = vi.fn(async () => ({ deliveryId: "d", status: "queued" as const }));
    deferExecWake(HALTED, { execSessionId: "held-back", line: "Exec completed (held-back, code 0)" }, deliver);
    registerDurableWake({
      kind: EXEC_WAKE_KIND,
      idempotencyKey: execWakeIdempotencyKey("exited-earlier"),
      sessionKey: HALTED,
      agentId: "main",
      createdAt: Date.now(),
      payload: { processId: "exited-earlier", command: "make", startedAt: 1, notifyOnExit: true },
    });

    const marked = markBackgroundCommandsOfSession(HALTED, HALT);
    expect(marked.marked).toBe(0);
    expect(getDurableWake(execWakeIdempotencyKey("exited-earlier"))).toBeDefined();

    marked.dropOwedExits();
    expect(getDurableWake(execWakeIdempotencyKey("exited-earlier"))).toBeUndefined();
    await flushExecWakeSummaryForTests(HALTED, deliver);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("ends nothing for a session with no command running", async () => {
    expect(await endCommands(OTHER)).toEqual({ ended: [], notEnded: [] });
    expect(await endCommands("  ")).toEqual({ ended: [], notEnded: [] });
  });
});
