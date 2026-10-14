import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { CronService } from "./service.js";
import { createCronStoreHarness, createNoopLogger } from "./service.test-harness.js";

/**
 * [BEHAVIOUR, operator ruling 2026-09-11] A scheduled job that names no owner
 * runs as the operator's and records that from then on. The run reports
 * `ownerAssumed`; the SERVICE writes the stamp, because the job the runner
 * holds is a JSON copy (service/ops.ts) -- a write there was proven lost on
 * mai on the first attempt (job 85b3a69c: "owner stamped" in the log,
 * createdBy still null in the store).
 */
const noopLogger = createNoopLogger();
const { makeStorePath } = createCronStoreHarness({ prefix: "player-one-cron-owner-stamp-" });
const OPERATOR = { provider: "webchat", senderId: "operator" };

async function withService(
  runIsolatedAgentJob: ReturnType<typeof vi.fn>,
  run: (context: { cron: CronService; storePath: string }) => Promise<void>,
) {
  const store = await makeStorePath();
  const cron = new CronService({
    cronEnabled: false,
    storePath: store.storePath,
    log: noopLogger,
    enqueueSystemEvent: vi.fn(),
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob: runIsolatedAgentJob as never,
  });
  await cron.start();
  try {
    await run({ cron, storePath: store.storePath });
  } finally {
    cron.stop();
    await store.cleanup();
  }
}

function addLegacyJob(cron: CronService, createdBy?: { provider: string; senderId: string }) {
  // No createdBy, no channel sender in the session key: every job created
  // before 0.3.205 stamped one.
  return cron.add({
    name: "legacy",
    enabled: true,
    ...(createdBy ? { createdBy } : {}),
    schedule: { kind: "every", everyMs: 3_600_000, anchorMs: Date.now() },
    sessionTarget: "isolated",
    wakeMode: "next-sentry",
    payload: { kind: "agentTurn", message: "run the backup" } as unknown as { kind: "agentTurn"; message: string },
    delivery: { mode: "none" } as unknown as { mode: "none" },
  });
}

describe("CronService stamps the assumed operator onto the stored job", () => {
  it("writes createdBy onto its own job and persists it when the run assumed the operator", async () => {
    const runner = vi.fn(async () => ({ status: "ok" as const, summary: "done", ownerAssumed: OPERATOR }));
    await withService(runner, async ({ cron, storePath }) => {
      const job = await addLegacyJob(cron);
      expect(job.createdBy).toBeUndefined();

      await cron.run(job.id, "force");

      const stored = (await cron.list({ includeDisabled: true })).find((entry) => entry.id === job.id);
      expect(stored?.createdBy).toEqual(OPERATOR);
      const onDisk = JSON.parse(await fs.readFile(storePath, "utf-8")) as {
        jobs: Array<{ id: string; createdBy?: unknown }>;
      };
      expect(onDisk.jobs.find((entry) => entry.id === job.id)?.createdBy).toEqual(OPERATOR);
    });
  });

  it("leaves a job alone when the run assumed nothing, and when the job already names an owner", async () => {
    const quiet = vi.fn(async () => ({ status: "ok" as const, summary: "done" }));
    await withService(quiet, async ({ cron }) => {
      const job = await addLegacyJob(cron);
      await cron.run(job.id, "force");
      const stored = (await cron.list({ includeDisabled: true })).find((entry) => entry.id === job.id);
      expect(stored?.createdBy).toBeUndefined();
    });

    const assuming = vi.fn(async () => ({ status: "ok" as const, summary: "done", ownerAssumed: OPERATOR }));
    await withService(assuming, async ({ cron }) => {
      const owned = await addLegacyJob(cron, { provider: "telegram", senderId: "12345" });
      await cron.run(owned.id, "force");
      const stored = (await cron.list({ includeDisabled: true })).find((entry) => entry.id === owned.id);
      expect(stored?.createdBy).toEqual({ provider: "telegram", senderId: "12345" });
    });
  });
});
