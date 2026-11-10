import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endBackgroundCommandsOfSession } from "./bash-process-halt.js";
import {
  getFinishedSession,
  getSession,
  resetProcessRegistryForTests,
  type ProcessSession,
} from "./bash-process-registry.js";
import { resetExecWakeBudgetsForTests } from "./bash-tools.exec-runtime.js";
import { execWakeIdempotencyKey } from "./bash-tools.exec-wake.js";
import { createExecTool } from "./bash-tools.exec.js";
import {
  getDurableWake,
  resetDurableWakeLedgerForTests,
  setDurableWakeLedgerPathForTests,
} from "./durable-wake-ledger.js";
import { killProcessTree } from "./shell-utils.js";

const delivered = vi.hoisted(() => [] as Array<{ sessionKey: string; idempotencyKey: string }>);

vi.mock("./session-input/system-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-input/system-delivery.js")>()),
  deliverSystemSessionInput: vi.fn(async (params: { sessionKey: string; idempotencyKey: string }) => {
    delivered.push({ sessionKey: params.sessionKey, idempotencyKey: params.idempotencyKey });
    return { status: "queued" };
  }),
}));

/**
 * A manager's halt ends the background commands of the sessions it halts
 * (Frank, 2026-11-10). Real commands, the real registry, supervisor and exit
 * notice; only the delivery into a chat is stood in for. The sessions are not
 * subagents, whose commands report no exit at all, so the notice is armed.
 */

const HALTED = "agent:main:dashboard:halted-worker";
const OTHER = "agent:main:dashboard:other-chat";
const HALT = { haltedAt: Date.UTC(2026, 10, 10, 9, 0, 0), haltedBy: "agent:main:subagent:lead" };
const HOLD = 'node -e "setTimeout(() => {}, 30000)"';

let ledgerDir = "";

beforeEach(() => {
  ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-halt-commands-"));
  setDurableWakeLedgerPathForTests(path.join(ledgerDir, "wakes.json"));
  delivered.length = 0;
  resetExecWakeBudgetsForTests();
});

const started: string[] = [];

afterEach(() => {
  for (const id of started.splice(0)) {
    const pid = getSession(id)?.pid;
    if (pid) {
      killProcessTree(pid);
    }
  }
  resetProcessRegistryForTests();
  resetDurableWakeLedgerForTests();
  setDurableWakeLedgerPathForTests(null);
  fs.rmSync(ledgerDir, { recursive: true, force: true });
});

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

async function finished(id: string) {
  await expect.poll(() => Boolean(getFinishedSession(id)), { timeout: 5_000, interval: 20 }).toBe(true);
  return getFinishedSession(id);
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("a halt and the background commands of the sessions it halts", () => {
  it("each background command records the chat whose exec started it", async () => {
    const session = await startInBackground(HALTED, HOLD);
    expect(session.sessionKey).toBe(HALTED);
    expect(session.backgrounded).toBe(true);
  });

  it("ends the halted session's commands, whole process group, and leaves another chat's", async () => {
    const halted = await startInBackground(HALTED, `${HOLD} & ${HOLD} & wait`);
    const other = await startInBackground(OTHER, HOLD);
    const haltedPid = halted.pid;

    const ended = endBackgroundCommandsOfSession(HALTED, HALT);

    expect(ended.map((entry) => entry.processId)).toEqual([halted.id]);
    const record = await finished(halted.id);
    expect(record).toMatchObject({ status: "killed", exitFailure: { kind: "branch-halt" } });
    expect(record?.exitFailure?.reason).toContain(`halted by ${HALT.haltedBy}`);
    if (haltedPid) {
      await expect.poll(() => isAlive(haltedPid), { timeout: 5_000, interval: 20 }).toBe(false);
    }
    expect(getSession(other.id)?.exited).toBe(false);
  });

  // Its exit wakes no one and leaves no record to replay after a restart.
  it("suppresses the exit notice of a command it ended", async () => {
    const session = await startInBackground(HALTED, HOLD);
    expect(getDurableWake(execWakeIdempotencyKey(session.id))).toBeDefined();

    endBackgroundCommandsOfSession(HALTED, HALT);
    await finished(session.id);
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Only this command's notice: an earlier test's cleanup may still be landing.
    expect(delivered.filter((entry) => entry.idempotencyKey === execWakeIdempotencyKey(session.id))).toEqual([]);
    expect(getDurableWake(execWakeIdempotencyKey(session.id))).toBeUndefined();
  });

  // The control: the same notice is delivered for a command that ends itself.
  it("still delivers the exit notice of a command that ends by itself", async () => {
    const session = await startInBackground(HALTED, 'node -e "setTimeout(() => console.log(42), 50)"');
    await finished(session.id);
    const own = () => delivered.filter((entry) => entry.idempotencyKey === execWakeIdempotencyKey(session.id));
    await expect.poll(() => own().length, { timeout: 5_000, interval: 20 }).toBe(1);
    expect(own()[0]).toMatchObject({ sessionKey: HALTED });
  });

  it("ends nothing for a session with no command running", () => {
    expect(endBackgroundCommandsOfSession(OTHER, HALT)).toEqual([]);
    expect(endBackgroundCommandsOfSession("  ", HALT)).toEqual([]);
  });
});
