/**
 * A schedule that goes takes its Project membership with it.
 *
 * Abnormality 3 of the 0.3.208 shakedown of tenant-1a2b3c4e: Testing's
 * `counts.scheduled_task` went 0 -> 3 in one run and stayed there. Three jobs
 * were gone from `cron.list` and three membership rows still named them --
 * two of them self-deleted one-shots, one removed through the RPC. Only the
 * `oc_cron` tool's own `remove` action unlinked, so every other removal path
 * leaked.
 *
 * These cover both halves the shakedown saw: an explicit removal, and a
 * one-shot deleting itself after a successful run.
 */
import { describe, expect, it, vi } from "vitest";

const { deleteLinksForEntityMock } = vi.hoisted(() => ({
  deleteLinksForEntityMock: vi.fn((_entityType: string, _entityId: string) => 1),
}));

vi.mock("../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../projects/store.js")>()),
  deleteLinksForEntity: (entityType: string, entityId: string) => deleteLinksForEntityMock(entityType, entityId),
}));

const { CronService } = await import("./service.js");
const { createCronStoreHarness, createFinishedBarrier, createNoopLogger, installCronTestHooks } =
  await import("./service.test-harness.js");

const logger = createNoopLogger();
const { makeStorePath } = createCronStoreHarness({ prefix: "player-one-cron-project-unlink-" });
installCronTestHooks({ logger });

function createCronService(storePath: string, onEvent?: (evt: { jobId: string; action: string }) => void) {
  return new CronService({
    storePath,
    cronEnabled: true,
    log: logger,
    enqueueSystemEvent: vi.fn(),
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    ...(onEvent ? { onEvent: onEvent as never } : {}),
  });
}

describe("a removed cron job leaves no scheduled_task membership", () => {
  it("unlinks on an explicit removal", async () => {
    deleteLinksForEntityMock.mockClear();
    const { storePath } = await makeStorePath();
    const cron = createCronService(storePath);
    await cron.start();
    try {
      const job = await cron.add({
        name: "removed by hand",
        enabled: true,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "main",
        wakeMode: "next-sentry",
        payload: { kind: "systemEvent", text: "ping" },
      });

      expect(deleteLinksForEntityMock).not.toHaveBeenCalled();
      await expect(cron.remove(job.id)).resolves.toEqual({ ok: true, removed: true });
      expect(deleteLinksForEntityMock).toHaveBeenCalledWith("scheduled_task", job.id);
    } finally {
      cron.stop();
    }
  });

  it("does not unlink when there was nothing to remove", async () => {
    deleteLinksForEntityMock.mockClear();
    const { storePath } = await makeStorePath();
    const cron = createCronService(storePath);
    await cron.start();
    try {
      await expect(cron.remove("no-such-job")).resolves.toEqual({ ok: true, removed: false });
      expect(deleteLinksForEntityMock).not.toHaveBeenCalled();
    } finally {
      cron.stop();
    }
  });

  it("unlinks when a one-shot deletes itself after a successful run", async () => {
    deleteLinksForEntityMock.mockClear();
    const { storePath } = await makeStorePath();
    const finished = createFinishedBarrier();
    const removed = new Promise<string>((resolve) => {
      const cron = createCronService(storePath, (evt) => {
        finished.onEvent(evt as never);
        if (evt.action === "removed") {
          resolve(evt.jobId);
        }
      });
      void (async () => {
        await cron.start();
        const job = await cron.add({
          name: "one-shot that deletes itself",
          enabled: true,
          schedule: { kind: "at", at: new Date("2025-12-13T00:00:02.000Z").toISOString() },
          sessionTarget: "main",
          wakeMode: "now",
          payload: { kind: "systemEvent", text: "hello" },
        });
        // The gateway sets deleteAfterRun itself for a one-shot.
        expect(cron.getJob(job.id)?.deleteAfterRun).toBe(true);
        vi.setSystemTime(new Date("2025-12-13T00:00:02.000Z"));
        await vi.runOnlyPendingTimersAsync();
      })();
    });

    const removedId = await removed;
    expect(deleteLinksForEntityMock).toHaveBeenCalledWith("scheduled_task", removedId);
  });

  it("does not fail a removal when the project store cannot answer", async () => {
    deleteLinksForEntityMock.mockClear();
    deleteLinksForEntityMock.mockImplementationOnce(() => {
      throw new Error("1p.db unavailable");
    });
    const { storePath } = await makeStorePath();
    const cron = createCronService(storePath);
    await cron.start();
    try {
      const job = await cron.add({
        name: "unlink throws",
        enabled: true,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "main",
        wakeMode: "next-sentry",
        payload: { kind: "systemEvent", text: "ping" },
      });

      await expect(cron.remove(job.id)).resolves.toEqual({ ok: true, removed: true });
      expect(cron.getJob(job.id)).toBeUndefined();
      expect(logger.warn).toHaveBeenCalled();
    } finally {
      cron.stop();
    }
  });
});
