// The ledger's own contract, with no producer in sight: attempts charged
// before work, the retry cap, parking, expiry, the per-boot cap and pacing,
// the off switch, and the difference between a delivery that can never work
// and one that might.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logInfoMock = vi.fn();
const logWarnMock = vi.fn();
vi.mock("../logger.js", () => ({
  logInfo: (message: string) => logInfoMock(message),
  logWarn: (message: string) => logWarnMock(message),
  logError: (message: string) => logWarnMock(message),
  logDebug: () => {},
  logSuccess: () => {},
}));

import {
  claimDurableWakeAttempt,
  deliverDurableWake,
  describeDurableWake,
  durableWakeScopeKey,
  DURABLE_WAKE_MAX_AGE_MS,
  DURABLE_WAKE_RELOAD_GAP_MS,
  type DurableWakeHandler,
  type DurableWakeInput,
  type DurableWakeRecord,
  type DurableWakeSend,
  forgetDurableWake,
  getDurableWake,
  listDurableWakes,
  MAX_DURABLE_WAKE_ATTEMPTS,
  MAX_DURABLE_WAKE_RELOAD_ACTIONS,
  registerDurableWake,
  registerDurableWakeHandler,
  reloadDurableWakes,
  resetDurableWakeLedgerForTests,
  scheduleDurableWakeReload,
  setDurableWakeLedgerPathForTests,
  unregisterDurableWakeHandlerForTests,
} from "./durable-wake-ledger.js";
import { SessionInputTargetNotFoundError } from "./session-input/types.js";

const KIND = "test-wake";

let tmpDir: string;
let ledgerFile: string;

const wake = (text = "wake up"): DurableWakeInput => ({ type: "exec-event", text });

function seed(overrides: Partial<Parameters<typeof registerDurableWake>[0]> = {}) {
  return registerDurableWake({
    kind: KIND,
    idempotencyKey: "wake:1",
    sessionKey: "agent:ops:main",
    agentId: "ops",
    payload: { label: "job one", scopeKey: "agent:ops:main" },
    ...overrides,
  });
}

function readLedgerFile(): DurableWakeRecord[] {
  return JSON.parse(fs.readFileSync(ledgerFile, "utf-8")) as DurableWakeRecord[];
}

function installHandler(handler: Partial<DurableWakeHandler> = {}): DurableWakeHandler {
  const full: DurableWakeHandler = {
    kind: KIND,
    reload: () => ({ action: "deliver", wake: wake() }),
    ...handler,
  };
  registerDurableWakeHandler(full);
  return full;
}

beforeEach(() => {
  logInfoMock.mockClear();
  logWarnMock.mockClear();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wake-ledger-"));
  ledgerFile = path.join(tmpDir, "wake-ledger.json");
  resetDurableWakeLedgerForTests();
  setDurableWakeLedgerPathForTests(ledgerFile);
});

afterEach(() => {
  unregisterDurableWakeHandlerForTests(KIND);
  resetDurableWakeLedgerForTests();
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("the ledger file", () => {
  it("persists a record and reads it back after the process that wrote it is gone", () => {
    seed();

    // Nothing in memory is consulted: this is the file on disk.
    const stored = readLedgerFile();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      kind: KIND,
      idempotencyKey: "wake:1",
      sessionKey: "agent:ops:main",
      agentId: "ops",
      attempts: 0,
      state: "pending",
    });
    expect(fs.statSync(ledgerFile).mode & 0o777).toBe(0o600);
  });

  it("does not reset an existing record's attempts when the same key registers again", () => {
    seed();
    claimDurableWakeAttempt("wake:1");

    seed();

    expect(getDurableWake("wake:1")?.attempts).toBe(1);
    expect(readLedgerFile()).toHaveLength(1);
  });

  it("survives a ledger file it cannot parse rather than failing the caller", () => {
    fs.writeFileSync(ledgerFile, "{ not json");

    expect(() => seed()).not.toThrow();
    expect(getDurableWake("wake:1")).toBeDefined();
  });
});

describe("rule a: an attempt is charged before the work", () => {
  it("writes attempts+1 to disk before the handler is asked what to do", async () => {
    let attemptsOnDiskDuringReload: number | undefined;
    installHandler({
      reload: () => {
        attemptsOnDiskDuringReload = readLedgerFile()[0]?.attempts;
        return { action: "deliver", wake: wake() };
      },
    });
    seed();
    // Control: the record was written with nothing spent.
    expect(readLedgerFile()[0].attempts).toBe(0);

    await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });

    expect(attemptsOnDiskDuringReload).toBe(1);
  });

  it("writes attempts+1 to disk before a live delivery is attempted", async () => {
    let attemptsOnDiskDuringSend: number | undefined;
    seed();

    await deliverDurableWake({
      idempotencyKey: "wake:1",
      wake: wake(),
      send: async () => {
        attemptsOnDiskDuringSend = readLedgerFile()[0]?.attempts;
        return "delivered";
      },
    });

    expect(attemptsOnDiskDuringSend).toBe(1);
  });

  it("leaves the attempt spent when the work crashes half way through", async () => {
    seed();

    const outcome = await deliverDurableWake({
      idempotencyKey: "wake:1",
      wake: wake(),
      send: async () => {
        throw new Error("gateway died mid-delivery");
      },
    });

    expect(outcome).toBe("retrying");
    expect(getDurableWake("wake:1")?.attempts).toBe(1);
  });
});

describe("rule b: the retry cap", () => {
  it("parks a record whose fourth attempt would begin, and names it once", () => {
    seed();

    for (let i = 0; i < MAX_DURABLE_WAKE_ATTEMPTS; i += 1) {
      expect(claimDurableWakeAttempt("wake:1").ok).toBe(true);
    }
    const overCap = claimDurableWakeAttempt("wake:1");

    expect(overCap).toEqual({ ok: false, reason: "parked" });
    expect(getDurableWake("wake:1")?.state).toBe("parked");
    const parkLines = logWarnMock.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("parked"));
    expect(parkLines).toHaveLength(1);
    expect(parkLines[0]).toContain("job one");
    expect(parkLines[0]).toContain("agent:ops:main");
  });

  it("never acts on a parked record again", async () => {
    const reload = vi.fn(() => ({ action: "deliver", wake: wake() }) as const);
    installHandler({ reload });
    seed();
    for (let i = 0; i <= MAX_DURABLE_WAKE_ATTEMPTS; i += 1) {
      claimDurableWakeAttempt("wake:1");
    }
    expect(getDurableWake("wake:1")?.state).toBe("parked");

    const summary = await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });

    expect(reload).not.toHaveBeenCalled();
    expect(summary.delivered).toBe(0);
  });

  it("keeps a parked record visible in the list rather than dropping it", () => {
    seed();
    for (let i = 0; i <= MAX_DURABLE_WAKE_ATTEMPTS; i += 1) {
      claimDurableWakeAttempt("wake:1");
    }

    const listed = listDurableWakes({ scopeKey: "agent:ops:main" });

    expect(listed).toHaveLength(1);
    expect(listed[0].state).toBe("parked");
    expect(describeDurableWake(listed[0])).toBe("job one");
    expect(durableWakeScopeKey(listed[0])).toBe("agent:ops:main");
  });

  it("filters the list by scope, so one chat never sees another's", () => {
    seed();
    seed({ idempotencyKey: "wake:2", sessionKey: "agent:other:main", payload: { scopeKey: "agent:other:main" } });

    expect(listDurableWakes({ scopeKey: "agent:ops:main" }).map((r) => r.idempotencyKey)).toEqual(["wake:1"]);
    expect(listDurableWakes()).toHaveLength(2);
  });
});

describe("rule c: boot pacing and the per-boot cap", () => {
  it("delivers reload wakes one at a time with a gap between them", async () => {
    installHandler();
    for (let i = 0; i < 3; i += 1) {
      seed({ idempotencyKey: `wake:${i}` });
    }
    const sentAt: number[] = [];

    await reloadDurableWakes({
      gapMs: 40,
      send: async () => {
        sentAt.push(Date.now());
        return "delivered";
      },
    });

    expect(sentAt).toHaveLength(3);
    // Two gaps between three wakes; the first goes out immediately.
    expect(sentAt[2] - sentAt[0]).toBeGreaterThanOrEqual(70);
  });

  it("uses a two-second gap by default", () => {
    expect(DURABLE_WAKE_RELOAD_GAP_MS).toBe(2_000);
  });

  it("takes the most recent first and parks the rest with one line", async () => {
    installHandler();
    const now = Date.now();
    const total = MAX_DURABLE_WAKE_RELOAD_ACTIONS + 2;
    for (let i = 0; i < total; i += 1) {
      seed({ idempotencyKey: `wake:${i}`, createdAt: now - i * 1_000 });
    }
    const delivered: string[] = [];

    const summary = await reloadDurableWakes({
      gapMs: 0,
      send: async ({ idempotencyKey }) => {
        delivered.push(idempotencyKey);
        return "delivered";
      },
    });

    expect(summary.delivered).toBe(MAX_DURABLE_WAKE_RELOAD_ACTIONS);
    expect(delivered[0]).toBe("wake:0");
    expect(delivered).not.toContain(`wake:${total - 1}`);
    expect(summary.parked).toBe(2);
    expect(getDurableWake(`wake:${total - 1}`)?.state).toBe("parked");
    const capLines = logWarnMock.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("per-boot"));
    expect(capLines).toHaveLength(1);
    expect(capLines[0]).toContain("parked 2 record(s)");
  });

  it("does not count rearm or drop actions against the per-boot deliver cap", async () => {
    const now = Date.now();
    const totalDeliver = MAX_DURABLE_WAKE_RELOAD_ACTIONS + 2;
    const totalRearm = MAX_DURABLE_WAKE_RELOAD_ACTIONS + 5;
    const totalDrop = 3;
    const kinds = new Map<string, "deliver" | "rearm" | "drop">();

    // Seed deliver records newest so they hit the cap first, then drop and rearm older.
    let offset = 0;
    for (let i = 0; i < totalDeliver; i += 1) {
      const key = `deliver:${i}`;
      kinds.set(key, "deliver");
      seed({ idempotencyKey: key, createdAt: now - offset++ * 1_000 });
    }
    for (let i = 0; i < totalDrop; i += 1) {
      const key = `drop:${i}`;
      kinds.set(key, "drop");
      seed({ idempotencyKey: key, createdAt: now - offset++ * 1_000 });
    }
    for (let i = 0; i < totalRearm; i += 1) {
      const key = `rearm:${i}`;
      kinds.set(key, "rearm");
      seed({ idempotencyKey: key, createdAt: now - offset++ * 1_000 });
    }

    installHandler({
      reload: (record) => {
        const mode = kinds.get(record.idempotencyKey);
        if (mode === "drop") {
          return { action: "drop" };
        }
        if (mode === "rearm") {
          return {
            action: "rearm",
            finished: new Promise<DurableWakeInput | undefined>(() => {}),
            preserveAttempts: true,
          };
        }
        return { action: "deliver", wake: wake() };
      },
    });

    const summary = await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });

    expect(summary).toMatchObject({
      delivered: MAX_DURABLE_WAKE_RELOAD_ACTIONS,
      rearmed: totalRearm,
      dropped: totalDrop,
      parked: 2,
    });
    expect(getDurableWake(`deliver:${totalDeliver - 1}`)).toMatchObject({
      state: "parked",
      parkedReason: "per-boot-cap",
      attempts: 0,
    });
    expect(getDurableWake(`rearm:${totalRearm - 1}`)).toMatchObject({
      state: "pending",
      attempts: 0,
    });
  });

  it("preserves attempts on clean rearm when preserveAttempts is set, while a throwing reload still burns attempts", async () => {
    let resolveFinished!: (input: DurableWakeInput | undefined) => void;
    installHandler({
      reload: (record) => {
        if (record.idempotencyKey === "wake:throws") {
          throw new Error("corrupt reload state");
        }
        return {
          action: "rearm",
          preserveAttempts: true,
          finished: new Promise<DurableWakeInput | undefined>((resolve) => {
            resolveFinished = resolve;
          }),
        };
      },
    });
    seed({ idempotencyKey: "wake:future" });
    seed({ idempotencyKey: "wake:throws" });

    const delivered: string[] = [];
    const send: DurableWakeSend = async ({ idempotencyKey }) => {
      delivered.push(idempotencyKey);
      return "delivered";
    };

    for (let boot = 0; boot < MAX_DURABLE_WAKE_ATTEMPTS + 1; boot += 1) {
      await reloadDurableWakes({ gapMs: 0, send });
    }

    expect(getDurableWake("wake:throws")).toMatchObject({
      state: "parked",
      parkedReason: "attempts",
      attempts: MAX_DURABLE_WAKE_ATTEMPTS,
    });
    expect(getDurableWake("wake:future")).toMatchObject({
      state: "pending",
      attempts: 0,
    });

    resolveFinished(wake("arrived after 4 restarts"));
    await vi.waitFor(() => expect(delivered).toEqual(["wake:future"]));
    expect(getDurableWake("wake:future")).toBeUndefined();
  });

  it("charges an attempt per boot, so three boots that never finish the work park the record", async () => {
    installHandler({
      // A reload that never gets as far as a delivery: the gateway dies here
      // on every boot. Nothing is delivered and nothing is retried, and the
      // record must still stop replaying.
      reload: () => ({ action: "rearm", finished: new Promise<DurableWakeInput | undefined>(() => {}) }),
    });
    seed();

    for (let boot = 0; boot < MAX_DURABLE_WAKE_ATTEMPTS; boot += 1) {
      await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });
    }
    expect(getDurableWake("wake:1")?.attempts).toBe(MAX_DURABLE_WAKE_ATTEMPTS);

    const fourth = await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });

    expect(fourth.parked).toBe(1);
    expect(getDurableWake("wake:1")?.state).toBe("parked");
  });
});

describe("rule d: the delivery key", () => {
  it("delivers a reload wake under the record's own idempotency key", async () => {
    installHandler();
    seed({ idempotencyKey: "exec-completion:abc123" });
    const keys: string[] = [];

    await reloadDurableWakes({
      gapMs: 0,
      send: async ({ idempotencyKey }) => {
        keys.push(idempotencyKey);
        return "delivered";
      },
    });

    expect(keys).toEqual(["exec-completion:abc123"]);
  });
});

describe("rule e: expiry", () => {
  it("drops records older than seven days on load and logs the count", async () => {
    installHandler();
    const now = Date.now();
    seed({ idempotencyKey: "fresh", createdAt: now - 1_000 });
    seed({ idempotencyKey: "stale", createdAt: now - DURABLE_WAKE_MAX_AGE_MS - 1 });

    const summary = await reloadDurableWakes({ gapMs: 0, now: () => now, send: async () => "delivered" });

    expect(summary.expired).toBe(1);
    expect(getDurableWake("stale")).toBeUndefined();
    expect(getDurableWake("fresh")).toBeUndefined(); // delivered, so retired
    expect(logInfoMock.mock.calls.map(([line]) => String(line)).join("\n")).toContain("dropped 1 record(s) older");
  });

  it("honors a handler's expiresAt override when deciding 7-day expiry", async () => {
    const now = Date.now();
    const dueAtMs = now - 60_000; // due 1 minute ago, even though created 7d + 1m ago
    installHandler({
      expiresAt: (record) => {
        const due = record.payload.dueAtMs;
        return typeof due === "number" ? due + DURABLE_WAKE_MAX_AGE_MS : undefined;
      },
    });
    seed({
      idempotencyKey: "still-fresh-by-due",
      createdAt: now - DURABLE_WAKE_MAX_AGE_MS - 60_000,
      payload: { dueAtMs },
    });
    seed({
      idempotencyKey: "expired-by-due",
      createdAt: now - DURABLE_WAKE_MAX_AGE_MS - 120_000,
      payload: { dueAtMs: now - DURABLE_WAKE_MAX_AGE_MS - 1 },
    });

    const delivered: string[] = [];
    const summary = await reloadDurableWakes({
      gapMs: 0,
      now: () => now,
      send: async ({ idempotencyKey }) => {
        delivered.push(idempotencyKey);
        return "delivered";
      },
    });

    expect(summary).toMatchObject({ expired: 1, delivered: 1 });
    expect(delivered).toEqual(["still-fresh-by-due"]);
    expect(getDurableWake("expired-by-due")).toBeUndefined();
  });

  it("lets a handler recover legacy parked records, but never records parked for exhausted attempts", async () => {
    const canRecoverParked = vi.fn((_record: DurableWakeRecord, _now: number) => true);
    installHandler({
      canRecoverParked,
      reload: () => ({
        action: "rearm",
        preserveAttempts: true,
        finished: new Promise<DurableWakeInput | undefined>(() => {}),
      }),
    });
    // Write one legacy parked record (no parkedReason) and one attempts-exhausted parked record.
    fs.writeFileSync(
      ledgerFile,
      JSON.stringify([
        {
          kind: KIND,
          idempotencyKey: "wake:legacy-parked",
          sessionKey: "agent:ops:main",
          agentId: "ops",
          createdAt: Date.now(),
          attempts: 3,
          state: "parked",
          payload: {},
        },
        {
          kind: KIND,
          idempotencyKey: "wake:attempts-parked",
          sessionKey: "agent:ops:main",
          agentId: "ops",
          createdAt: Date.now(),
          attempts: 3,
          state: "parked",
          parkedReason: "attempts",
          payload: {},
        },
      ]),
    );

    const summary = await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });

    expect(summary).toMatchObject({ found: 2, rearmed: 1, parked: 0 });
    expect(canRecoverParked).toHaveBeenCalledTimes(1);
    expect(canRecoverParked.mock.calls[0]?.[0]?.idempotencyKey).toBe("wake:legacy-parked");
    expect(getDurableWake("wake:legacy-parked")).toMatchObject({
      state: "pending",
      attempts: 0,
      attemptsHealed: true,
    });
    expect(getDurableWake("wake:attempts-parked")).toMatchObject({
      state: "parked",
      parkedReason: "attempts",
      attempts: 3,
    });
  });

  it("one-shot heals a legacy pending row at MAX_DURABLE_WAKE_ATTEMPTS, but still parks a crash-looping row after 3 more boots", async () => {
    let shouldThrow = true;
    installHandler({
      canRecoverParked: () => true,
      reload: () => {
        if (shouldThrow) {
          throw new Error("reload crash");
        }
        return {
          action: "rearm",
          preserveAttempts: true,
          finished: new Promise<DurableWakeInput | undefined>(() => {}),
        };
      },
    });
    fs.writeFileSync(
      ledgerFile,
      JSON.stringify([
        {
          kind: KIND,
          idempotencyKey: "wake:pending-at-3",
          sessionKey: "agent:ops:main",
          agentId: "ops",
          createdAt: Date.now(),
          attempts: MAX_DURABLE_WAKE_ATTEMPTS,
          state: "pending",
          payload: {},
        },
      ]),
    );

    // Boot 1 heals once (attempts 3 -> 0, attemptsHealed: true) then burns attempt 1 on throw.
    for (let boot = 0; boot < MAX_DURABLE_WAKE_ATTEMPTS; boot += 1) {
      const s = await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });
      expect(s.failed).toBe(1);
      expect(getDurableWake("wake:pending-at-3")).toMatchObject({
        state: "pending",
        attempts: boot + 1,
        attemptsHealed: true,
      });
    }

    // Boot 4 sees attempts === 3 with attemptsHealed: true -> never healed a second time -> parks.
    const fourth = await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });
    expect(fourth.parked).toBe(1);
    expect(getDurableWake("wake:pending-at-3")).toMatchObject({
      state: "parked",
      parkedReason: "attempts",
      attempts: MAX_DURABLE_WAKE_ATTEMPTS,
      attemptsHealed: true,
    });

    // Boot 5 stays permanently parked even if reload stops throwing.
    shouldThrow = false;
    const fifth = await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });
    expect(fifth).toMatchObject({ rearmed: 0, delivered: 0 });
    expect(getDurableWake("wake:pending-at-3")?.state).toBe("parked");
  });

  it("ages out a parked record too, so the list does not grow for ever", async () => {
    installHandler();
    const now = Date.now();
    seed({ idempotencyKey: "old-parked", createdAt: now - DURABLE_WAKE_MAX_AGE_MS - 1 });
    for (let i = 0; i <= MAX_DURABLE_WAKE_ATTEMPTS; i += 1) {
      claimDurableWakeAttempt("old-parked");
    }
    expect(getDurableWake("old-parked")?.state).toBe("parked");

    const summary = await reloadDurableWakes({ gapMs: 0, now: () => now, send: async () => "delivered" });

    expect(summary.expired).toBe(1);
    expect(listDurableWakes()).toHaveLength(0);
  });
});

describe("rule c: the reload waits for boot to be over", () => {
  it("does not touch a record until the boot window has cleared", async () => {
    installHandler();
    seed();
    let releaseBootWindow!: () => void;
    const bootWindow = new Promise<void>((resolve) => {
      releaseBootWindow = resolve;
    });
    const send = vi.fn(async (_params: Parameters<DurableWakeSend>[0]) => "delivered" as const);

    const done = new Promise<void>((resolve) => {
      scheduleDurableWakeReload({ send, waitForBootWindow: () => bootWindow, onDone: () => resolve() });
    });
    // A wake opens a turn, so nothing may go out while boot is still working.
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    expect(getDurableWake("wake:1")?.attempts).toBe(0);

    releaseBootWindow();
    await done;

    expect(send).toHaveBeenCalledOnce();
  });

  it("schedules once per boot, however many times it is called", async () => {
    installHandler();
    seed();
    const send = vi.fn(async (_params: Parameters<DurableWakeSend>[0]) => "delivered" as const);
    let runs = 0;

    const done = new Promise<void>((resolve) => {
      scheduleDurableWakeReload({ send, waitForBootWindow: async () => runs++, onDone: () => resolve() });
      scheduleDurableWakeReload({ send, waitForBootWindow: async () => runs++, onDone: () => resolve() });
    });
    await done;

    expect(runs).toBe(1);
    expect(send).toHaveBeenCalledOnce();
  });
});

describe("rule f: permanent and transient delivery failures", () => {
  it("removes the record when the target chat is gone, with no retry", async () => {
    vi.useFakeTimers();
    seed();

    const outcome = await deliverDurableWake({
      idempotencyKey: "wake:1",
      wake: wake(),
      send: async () => {
        throw new SessionInputTargetNotFoundError("target chat no longer exists");
      },
    });

    expect(outcome).toBe("permanent");
    expect(getDurableWake("wake:1")).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("costs one attempt and retries after 30s, then after 2 minutes, then parks", async () => {
    vi.useFakeTimers();
    seed();
    const sendAt: number[] = [];
    const send = async () => {
      sendAt.push(Date.now());
      throw new Error("queue busy");
    };

    await deliverDurableWake({ idempotencyKey: "wake:1", wake: wake(), send });
    expect(getDurableWake("wake:1")?.attempts).toBe(1);

    await vi.advanceTimersByTimeAsync(29_000);
    expect(sendAt).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sendAt).toHaveLength(2);
    expect(getDurableWake("wake:1")?.attempts).toBe(2);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(sendAt).toHaveLength(3);
    expect(getDurableWake("wake:1")?.attempts).toBe(MAX_DURABLE_WAKE_ATTEMPTS);
    // The third failure has nowhere left to go, so it parks rather than
    // waiting on a retry that could never be allowed to run.
    expect(getDurableWake("wake:1")?.state).toBe("parked");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retires the record once a retry succeeds", async () => {
    vi.useFakeTimers();
    seed();
    let calls = 0;
    const send = async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("queue busy");
      }
      return "delivered" as const;
    };

    await deliverDurableWake({ idempotencyKey: "wake:1", wake: wake(), send });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(calls).toBe(2);
    expect(getDurableWake("wake:1")).toBeUndefined();
  });
});

describe("rule g: the off switch", () => {
  it("drops the whole queue for a kind whose feature is switched off, logging the count", async () => {
    const reload = vi.fn(() => ({ action: "deliver", wake: wake() }) as const);
    installHandler({ enabled: () => false, reload });
    seed({ idempotencyKey: "wake:a" });
    seed({ idempotencyKey: "wake:b" });

    const summary = await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });

    expect(summary.disabled).toBe(2);
    expect(reload).not.toHaveBeenCalled();
    expect(listDurableWakes()).toHaveLength(0);
    expect(logInfoMock.mock.calls.map(([line]) => String(line)).join("\n")).toContain("dropped 2 record(s)");
  });

  it("keeps the queue when the enablement check itself throws", async () => {
    installHandler({
      enabled: () => {
        throw new Error("config unreadable");
      },
    });
    seed();

    const summary = await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });

    expect(summary.disabled).toBe(0);
    expect(summary.delivered).toBe(1);
  });
});

describe("a producer that defers its own wake", () => {
  it("leaves the record pending, so the producer still owns it", async () => {
    seed();

    const outcome = await deliverDurableWake({
      idempotencyKey: "wake:1",
      wake: wake(),
      send: async () => "deferred",
    });

    expect(outcome).toBe("deferred");
    expect(getDurableWake("wake:1")?.state).toBe("pending");

    forgetDurableWake("wake:1");
    expect(getDurableWake("wake:1")).toBeUndefined();
  });
});

describe("a record the ledger never stored", () => {
  it("still delivers the live wake once, and charges nothing", async () => {
    const send = vi.fn(async (_params: Parameters<DurableWakeSend>[0]) => "delivered" as const);

    const outcome = await deliverDurableWake({
      idempotencyKey: "never-stored",
      wake: wake(),
      unrecordedSessionKey: "agent:ops:main",
      send,
    });

    expect(outcome).toBe("delivered");
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0]).toMatchObject({ sessionKey: "agent:ops:main", idempotencyKey: "never-stored" });
    expect(listDurableWakes()).toHaveLength(0);
  });

  it("does nothing at all without that fallback", async () => {
    const send = vi.fn(async () => "delivered" as const);

    const outcome = await deliverDurableWake({ idempotencyKey: "never-stored", wake: wake(), send });

    expect(outcome).toBe("missing");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("a record whose kind has no handler", () => {
  it("is left alone rather than acted on or dropped", async () => {
    seed({ kind: "kind-from-a-later-build" });

    const summary = await reloadDurableWakes({ gapMs: 0, send: async () => "delivered" });

    expect(summary.delivered).toBe(0);
    expect(getDurableWake("wake:1")?.attempts).toBe(0);
    expect(listDurableWakes()).toHaveLength(1);
  });
});
