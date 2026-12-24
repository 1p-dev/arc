// When a chat over its hourly wakes hears about the exits that were held back.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { otherInput, logInfo } = vi.hoisted(() => ({
  otherInput: vi.fn((_sessionKey: string, _sinceMs: number) => false),
  logInfo: vi.fn((_line: string) => {}),
}));
vi.mock("./bash-tools.exec-wake-other-input.js", () => ({
  hasOtherInputSince: (sessionKey: string, sinceMs: number) => otherInput(sessionKey, sinceMs),
}));
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "agents/exec-wake" ? { ...logger, info: logInfo } : logger;
    },
  };
});

import {
  createExecWakeSend,
  dropDeferredExecWakes,
  execWakeDelayMinutes,
  execWakeIdempotencyKey,
  resetExecWakeBudgetsForTests,
} from "./bash-tools.exec-wake.js";
import {
  listDurableWakes,
  registerDurableWake,
  resetDurableWakeLedgerForTests,
  setDurableWakeLedgerPathForTests,
} from "./durable-wake-ledger.js";
import type { DeliverSessionInputParams } from "./session-input/types.js";

const CHAT = "agent:ops:main";
const START = Date.UTC(2026, 0, 5, 9, 0, 0);
const MINUTE = 60_000;

const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
  deliveryId: "delivery-1",
  status: "queued" as const,
}));
const send = createExecWakeSend(deliver as never);
let ledgerDir: string;

async function finish(id: string): Promise<"delivered" | "deferred"> {
  registerDurableWake({
    kind: "exec-exit",
    idempotencyKey: execWakeIdempotencyKey(id),
    sessionKey: CHAT,
    agentId: "ops",
    createdAt: Date.now(),
    payload: { processId: id },
  });
  return await send({
    sessionKey: CHAT,
    idempotencyKey: execWakeIdempotencyKey(id),
    wake: { type: "exec-event", text: `Exec completed (${id})`, summaryLine: `Exec completed (${id})` },
  });
}

async function useUpWakes(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    expect(await finish(`own-${i}`)).toBe("delivered");
  }
  deliver.mockClear();
}

const pass = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * MINUTE);
const reportedIds = () =>
  deliver.mock.calls.map(([params]) => (params.input as { data?: { execSessionIds?: string[] } }).data?.execSessionIds);

beforeEach(async () => {
  vi.useFakeTimers({ now: START });
  ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "exec-wake-summary-"));
  resetDurableWakeLedgerForTests();
  setDurableWakeLedgerPathForTests(path.join(ledgerDir, "wake-ledger.json"));
  resetExecWakeBudgetsForTests();
  otherInput.mockReset();
  otherInput.mockReturnValue(false);
  deliver.mockClear();
  await useUpWakes();
  logInfo.mockClear();
});

afterEach(() => {
  resetExecWakeBudgetsForTests();
  resetDurableWakeLedgerForTests();
  fs.rmSync(ledgerDir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("summaries of held command exits", () => {
  it("sends what is held five minutes after the first held exit", async () => {
    expect(await finish("held-1")).toBe("deferred");
    await pass(3);
    expect(await finish("held-2")).toBe("deferred");
    await pass(1.9);
    expect(deliver).not.toHaveBeenCalled();
    await pass(0.1);
    expect(reportedIds()).toEqual([["held-1", "held-2"]]);
  });

  it("turns a hundred exits at once into one summary", async () => {
    for (let i = 0; i < 100; i += 1) {
      await finish(`batch-${i}`);
    }
    await pass(30);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(reportedIds()[0]).toHaveLength(100);
  });

  it("leaves the six wakes of the next hour untouched", async () => {
    await finish("held-1");
    await pass(61);
    deliver.mockClear();
    for (let i = 0; i < 6; i += 1) {
      expect(await finish(`later-${i}`)).toBe("delivered");
    }
  });

  it("waits 5, 5, 10, 20 and 20 minutes while a chat only answers its own summaries", async () => {
    const sentAt: number[] = [];
    deliver.mockImplementation(async (params) => {
      if (params.idempotencyKey.startsWith("exec-completion-summary:")) {
        sentAt.push((Date.now() - START) / MINUTE);
      }
      return { deliveryId: "delivery-1", status: "queued" as const };
    });
    await finish("round-0");
    for (let round = 1; round <= 4; round += 1) {
      const before = sentAt.length;
      while (sentAt.length === before) {
        await pass(1);
      }
      await finish(`round-${round}`);
    }
    await pass(20);
    expect(sentAt).toEqual([5, 10, 20, 40, 60]);
  });

  it("goes back to five minutes when something else reaches the chat", async () => {
    await finish("round-0");
    await pass(5);
    await finish("round-1");
    await pass(5);
    await finish("round-2");
    expect(deliver).toHaveBeenCalledTimes(2);
    otherInput.mockReturnValue(true);
    await pass(5);
    expect(deliver).toHaveBeenCalledTimes(3);
  });

  it("keeps the exits of a summary that failed and sends them with the next one", async () => {
    deliver.mockRejectedValueOnce(new Error("store busy"));
    await finish("held-1");
    await pass(5);
    expect(deliver).toHaveBeenCalledTimes(1);
    await finish("held-2");
    await pass(5);
    expect(reportedIds()).toEqual([["held-1"], ["held-1", "held-2"]]);
    expect(deliver.mock.calls[1]?.[0].idempotencyKey).not.toBe(deliver.mock.calls[0]?.[0].idempotencyKey);
    expect(listDurableWakes().map((record) => record.idempotencyKey)).not.toContain("exec-completion:held-1");
  });

  it("stops repeating after three failures until another exit is held", async () => {
    deliver.mockRejectedValue(new Error("store busy"));
    await finish("held-1");
    await pass(40);
    expect(deliver).toHaveBeenCalledTimes(3);
    deliver.mockReset();
    deliver.mockResolvedValue({ deliveryId: "delivery-1", status: "queued" });
    await finish("held-2");
    await pass(5);
    expect(reportedIds()).toEqual([["held-1", "held-2"]]);
  });

  it("sends what three failures left behind once a single exit is delivered", async () => {
    deliver.mockRejectedValue(new Error("store busy"));
    await finish("held-1");
    await pass(61);
    expect(deliver).toHaveBeenCalledTimes(3);
    deliver.mockReset();
    deliver.mockResolvedValue({ deliveryId: "delivery-1", status: "queued" });
    expect(await finish("single")).toBe("delivered");
    await pass(1);
    expect(reportedIds()).toEqual([undefined, ["held-1"]]);
  });

  it("drops the exits of a chat that no longer exists", async () => {
    const gone = new Error("no such chat");
    gone.name = "SessionInputTargetNotFoundError";
    deliver.mockRejectedValueOnce(gone);
    await finish("held-1");
    await pass(30);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(listDurableWakes().map((record) => record.idempotencyKey)).not.toContain("exec-completion:held-1");
  });

  it("sends nothing after a halt dropped what was held, even when a send was under way", async () => {
    await finish("held-1");
    dropDeferredExecWakes(CHAT);
    await pass(10);
    expect(deliver).not.toHaveBeenCalled();

    let fail: (error: Error) => void = () => {};
    deliver.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
    await finish("held-2");
    await pass(5);
    expect(deliver).toHaveBeenCalledTimes(1);
    dropDeferredExecWakes(CHAT);
    fail(new Error("store busy"));
    await pass(10);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("logs each held exit with the time its summary is due", async () => {
    await finish("held-1");
    expect(logInfo).toHaveBeenCalledWith(
      `evt=exec-wake-held session=${CHAT} exec=held-1 held=1 dueAt=${new Date(START + 5 * MINUTE).toISOString()}`,
    );
  });

  it("tells how late an exit may be, and nothing while a wake is left", async () => {
    expect(execWakeDelayMinutes("agent:ops:fresh")).toBeUndefined();
    expect(execWakeDelayMinutes(CHAT)).toBe(5);
    await finish("round-0");
    await pass(5);
    await finish("round-1");
    expect(execWakeDelayMinutes(CHAT)).toBe(10);
    await pass(56);
    expect(execWakeDelayMinutes(CHAT)).toBeUndefined();
  });
});
