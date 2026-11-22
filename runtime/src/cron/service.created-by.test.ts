/**
 * Provenance survives the store.
 *
 * `createdBy` is the channel identity of the turn that created a task, and
 * elevation reads it as the job's owner -- the only reading that names a person
 * on a task created in a dashboard chat, where the session key names none. It
 * is accepted on `cron.add`, trimmed by `normalizeCronJobCreate`, and then it
 * has to reach the file, because a run resolves elevation from the STORED job
 * and nothing else.
 *
 * That last step was missing: `createJob` builds the job field by field and did
 * not copy it, so a live tenant's `cron/jobs.json` recorded `"createdBy": null`
 * for a job created with one and the run fell through to the weakest reading of
 * the owner ladder (0.3.205 N2). These pin the whole path -- the returned job,
 * the bytes on disk, and a cold reader -- because the defect was invisible to
 * every test that built its job by hand.
 */
import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { CronService } from "./service.js";
import { createCronStoreHarness, createNoopLogger, installCronTestHooks } from "./service.test-harness.js";
import type { CronJob, CronJobCreatedBy } from "./types.js";

const logger = createNoopLogger();
const { makeStorePath } = createCronStoreHarness({ prefix: "player-one-cron-created-by-" });
installCronTestHooks({ logger });

type CronAddInput = Parameters<CronService["add"]>[0];

const OWNER: CronJobCreatedBy = { provider: "webchat", senderId: "client:abc" };

function newService(storePath: string) {
  return new CronService({
    storePath,
    cronEnabled: true,
    log: logger,
    enqueueSystemEvent: vi.fn(),
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const, summary: "done" })),
  });
}

function addInput(name: string, createdBy?: CronJobCreatedBy): CronAddInput {
  return {
    name,
    enabled: false,
    sessionKey: "agent:main:dashboard:07cdf482-1874-414d-b894-9d999809077f",
    ...(createdBy ? { createdBy } : {}),
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "run the backup" },
    delivery: { mode: "none" },
  };
}

async function withService<T>(storePath: string, run: (cron: CronService) => Promise<T>): Promise<T> {
  const cron = newService(storePath);
  await cron.start();
  try {
    return await run(cron);
  } finally {
    cron.stop();
  }
}

async function readStoredJobs(storePath: string): Promise<CronJob[]> {
  const raw = JSON.parse(await fs.readFile(storePath, "utf-8")) as { jobs?: CronJob[] };
  return raw.jobs ?? [];
}

describe("cron createdBy", () => {
  it("persists the creating identity, and a cold reader gets it back", async () => {
    const { storePath } = await makeStorePath();

    const added = await withService(storePath, async (cron) => {
      const owned = await cron.add(addInput("owned", OWNER));
      // The control: the same call with nothing stamped keeps nothing, so the
      // assertion above cannot be reading something the builder invents.
      const unowned = await cron.add(addInput("unowned"));
      return { owned, unowned };
    });
    expect(added.owned.createdBy).toEqual(OWNER);
    expect(added.unowned.createdBy).toBeUndefined();

    // The bytes, which is where the tenant read `"createdBy": null`.
    const stored = await readStoredJobs(storePath);
    expect(stored.find((job) => job.name === "owned")?.createdBy).toEqual(OWNER);
    expect(stored.find((job) => job.name === "unowned")?.createdBy).toBeUndefined();

    // A second process on the same file: what a run actually resolves against.
    const reloaded = await withService(storePath, async (cron) => await cron.list({ includeDisabled: true }));
    expect(reloaded.find((job) => job.name === "owned")?.createdBy).toEqual(OWNER);
    expect(reloaded.find((job) => job.name === "unowned")?.createdBy).toBeUndefined();
  });

  it("carries the identity through a backup restore, which builds the job the same way", async () => {
    const { storePath } = await makeStorePath();
    const portable = await withService(storePath, async (cron) => await cron.add(addInput("owned", OWNER)));

    const { storePath: restoredPath } = await makeStorePath();
    const restored = await withService(restoredPath, async (cron) => {
      await cron.restorePortable(portable, { overwrite: false });
      return await cron.list({ includeDisabled: true });
    });

    expect(restored).toHaveLength(1);
    expect(restored[0]?.id).toBe(portable.id);
    expect(restored[0]?.createdBy).toEqual(OWNER);
  });

  it("does not let a patch re-point ownership", async () => {
    // Provenance is stamped once. `cron.update` has no `createdBy` on the wire
    // and `applyJobPatch` copies none, so a job cannot acquire an owner it was
    // not created with -- which is what keeps the ladder's first rung from
    // becoming a claim surface for anybody who can patch a job.
    const { storePath } = await makeStorePath();
    const patched = await withService(storePath, async (cron) => {
      const job = await cron.add(addInput("unowned"));
      await cron.update(job.id, { createdBy: OWNER });
      return await cron.list({ includeDisabled: true });
    });
    expect(patched[0]?.createdBy).toBeUndefined();
  });

  it("keeps who wrote a job's words on disk, and a backup restore leaves it behind (cron/written-by.ts)", async () => {
    const { storePath } = await makeStorePath();
    const portable = await withService(
      storePath,
      async (cron) => await cron.add({ ...addInput("operator's"), writtenBy: "operator" }),
    );
    expect((await readStoredJobs(storePath))[0]?.writtenBy).toBe("operator");

    const { storePath: restoredPath } = await makeStorePath();
    const restored = await withService(restoredPath, async (cron) => {
      await cron.restorePortable(portable, { overwrite: false });
      return await cron.list({ includeDisabled: true });
    });
    expect(restored[0]?.id).toBe(portable.id);
    expect(restored[0]?.writtenBy).toBeUndefined();
  });

  // The session that made a job is what a harness rule reads as its maker (`agents/harness-permissions/job-maker.ts`).
  // Who moves it on an edit is the gateway's to say (`gateway/server-methods/cron.ts`); a sessionKey never does.
  it("keeps the session that made a job on disk, a sessionKey edit leaves it, and a backup restore drops it", async () => {
    const { storePath } = await makeStorePath();
    const portable = await withService(storePath, async (cron) => {
      const made = await cron.add({ ...addInput("made"), makerSessionKey: "agent:helper:main" });
      await cron.update(made.id, { sessionKey: "agent:main:main" });
      return (await cron.list({ includeDisabled: true }))[0];
    });
    const [stored] = await readStoredJobs(storePath);
    // The patch moved where it runs, and not who made it.
    expect(stored).toMatchObject({ sessionKey: "agent:main:main", makerSessionKey: "agent:helper:main" });

    const { storePath: restoredPath } = await makeStorePath();
    const restored = await withService(restoredPath, async (cron) => {
      await cron.restorePortable(portable, { overwrite: false });
      return await cron.list({ includeDisabled: true });
    });
    expect(restored[0]?.id).toBe(portable.id);
    expect(restored[0]?.makerSessionKey).toBeUndefined();
  });

  // The review of lane G (eddd3a0a5b), G2: the jobs the making turn descends from are the runtime's stamp, as the
  // maker is, so a backup restore drops them too: a portable file could otherwise name any lineage.
  it("keeps the jobs a job descends from on disk, and a backup restore drops them", async () => {
    const { storePath } = await makeStorePath();
    const portable = await withService(storePath, async (cron) => {
      await cron.add({ ...addInput("made"), makerSessionKey: "agent:helper:main", parentJobs: ["job-t"] });
      return (await cron.list({ includeDisabled: true }))[0];
    });
    const [stored] = await readStoredJobs(storePath);
    expect(stored).toMatchObject({ parentJobs: ["job-t"] });

    const { storePath: restoredPath } = await makeStorePath();
    const restored = await withService(restoredPath, async (cron) => {
      await cron.restorePortable({ ...portable, parentJobs: ["job-forged"] }, { overwrite: false });
      return await cron.list({ includeDisabled: true });
    });
    expect(restored[0]?.id).toBe(portable.id);
    expect(restored[0]).not.toHaveProperty("parentJobs");
  });
});
