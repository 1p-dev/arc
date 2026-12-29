/**
 * A full backup restored into a fresh instance, by download and drop.
 *
 * The plan's two-instance end-to-end check (private-repo/1p/plans/backup-restore/
 * full-export-import.md, "Verification"): seed alpha, back it up whole, drop
 * the parts on a freshly booted beta, restore, restart, and assert through RPC
 * that what alpha had arrived and arrived paused, that Go live releases exactly
 * the hold, and that beta, once in use, refuses a second full restore while
 * Import chosen items still merges. Moving the same backup by code is lane 6's
 * `backup-move.test.ts`.
 *
 * Every step goes through what an operator's browser uses: the RPCs, the
 * prepared download links and the chunked upload route. The password re-check
 * is real: each instance boots with the platform's seed user and the client
 * signs in as a browser device (`connectSignedInOperator`).
 *
 * Full boot, because the minimal one keeps `1p.db` and the session store in
 * memory, and the cron service on, because scheduled tasks are part of the
 * hold. The harness disables respawn and supervises nothing, so the restore
 * waits for a manual restart; `beta.restart()` is the operator's restart.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  ExportStartResponse,
  ExportStatusResponse,
  ImportGoLiveResponse,
  ImportPlanResponse,
  ImportResolutionV7,
  ImportStatusResponse,
  ImportStatusV7,
} from "../../src/backup/full-contracts.js";
import { playerOneWorkspaceDir } from "../../src/canon/paths.js";
import type { GatewayClient } from "../../src/gateway/client.js";
import { sleep } from "../../src/utils.js";
import { waitForResponsiveInstance } from "./harness-provider.js";
import { connectSignedInOperator } from "./instance-clients.js";
import {
  type PlayerOneInstance,
  type PlayerOneInstancePair,
  startPlayerOneInstancePair,
  waitForProvisionedAgent,
} from "./player-one-instance.js";

const BOOT_TIMEOUT_MS = 480_000;
const STEP_TIMEOUT_MS = 600_000;
const POLL_MS = 1_000;
const CHUNK_BYTES = 8 * 1024 * 1024;

const OPERATOR = "restore-operator";
const PASSWORD = "restore-e2e-passphrase-long-enough"; // secret-scan-ok: test fixture
const REAUTH = { password: PASSWORD };
const TASK_NAME = "Restore e2e morning summary";

// What the Restore tab's Restore everything sends: the backup's version wins.
// On a fresh instance the only clashes are its built-in items, which a full
// restore replaces in any case (Engram's excepted).
const EVERYTHING: ImportResolutionV7 = {
  missingDeps: "abort",
  defaultCollision: "overwrite",
  selection: { mode: "all", except: [] },
};

type CronJob = { id: string; name?: string; enabled?: boolean };

/** How much of each child gateway's stderr a failure carries. */
const STDERR_TAIL_CHARS = 8_000;

/** Runs a step; if it fails, the failure carries the tail of each child gateway's stderr, where the cause usually is. */
async function withGatewayLogs<T>(instances: Array<PlayerOneInstance | undefined>, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    const tails = instances
      .filter((instance): instance is PlayerOneInstance => instance !== undefined)
      .map(
        (instance) => `--- ${instance.name} stderr (tail) ---\n${instance.stderr.join("").slice(-STDERR_TAIL_CHARS)}`,
      );
    throw new Error([error instanceof Error ? error.message : String(error), ...tails].join("\n"), { cause: error });
  }
}

async function waitFor<T>(label: string, read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (done(last)) {
      return last;
    }
    await sleep(POLL_MS);
  }
  throw new Error(`${label} never finished; last seen ${JSON.stringify(last)}`);
}

async function importStatus(client: GatewayClient, importId: string): Promise<ImportStatusResponse> {
  return await client.request<ImportStatusResponse>("backup.import.status", { importId });
}

async function waitForImport(
  client: GatewayClient,
  importId: string,
  statuses: ImportStatusV7[],
): Promise<ImportStatusResponse> {
  return await waitFor(
    `import ${importId} reaching ${statuses.join(" or ")}`,
    async () => await importStatus(client, importId),
    (status) => statuses.includes(status.status) || status.status === "failed" || status.status === "needs_attention",
  );
}

async function cronJobs(client: GatewayClient): Promise<CronJob[]> {
  const page = await client.request<{ jobs?: CronJob[]; items?: CronJob[] }>("cron.list", { includeDisabled: true });
  return page.jobs ?? page.items ?? [];
}

/** Backs alpha up whole and downloads every prepared part, the manifest last. */
async function backUpAndDownload(
  alpha: PlayerOneInstance,
  client: GatewayClient,
): Promise<Array<{ name: string; bytes: Buffer }>> {
  const started = await client.request<ExportStartResponse>("backup.export.start", {
    scope: { kind: "instance" },
    selection: {
      agents: "all",
      skills: "all",
      projectSkills: "all",
      systemNotes: "all",
      workspaces: "all",
      jobs: "all",
      flows: "all",
      memorySystems: "all",
      scheduledTasks: "all",
      contactLists: "all",
      chats: "all",
      instance: "all",
    },
    flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false },
    reauth: REAUTH,
  });
  const ready = await waitFor(
    `export ${started.exportId}`,
    async () => await client.request<ExportStatusResponse>("backup.export.status", { exportId: started.exportId }),
    (status) => status.phase === "done" || status.phase === "failed",
  );
  expect(ready.phase, ready.error ?? "").toBe("done");
  // A CLI loopback client (`alpha.rpc`, mode: "cli") still gets status without
  // download links or serve tokens (`backup/gateway.ts` localHostOperator gate).
  const cliStatus = await alpha.rpc<
    ExportStatusResponse & { parts: Array<ExportStatusResponse["parts"][number] & { serveToken?: string }> }
  >("backup.export.status", { exportId: started.exportId });
  expect(cliStatus.phase).toBe("done");
  expect(cliStatus.manifestUrl, "CLI loopback client gets no manifest link").toBeNull();
  expect(cliStatus.infoUrl ?? null, "CLI loopback client gets no info link").toBeNull();
  expect(cliStatus.bundleUrl ?? null, "CLI loopback client gets no bundle link").toBeNull();
  expect(cliStatus.parts.length).toBeGreaterThan(0);
  for (const part of cliStatus.parts) {
    expect(part.downloadUrl, `CLI loopback client gets no link for part ${part.partNumber}`).toBeNull();
    expect(part.serveToken ?? "", `CLI loopback client gets no serveToken for part ${part.partNumber}`).toBe("");
  }
  const files: Array<{ name: string; bytes: Buffer }> = [];
  for (const part of ready.parts) {
    expect(part.downloadUrl, `part ${part.partNumber} has a link`).toBeTruthy();
    const response = await fetch(`${alpha.httpUrl}${part.downloadUrl}`);
    expect(response.status).toBe(200);
    files.push({ name: part.filename, bytes: Buffer.from(await response.arrayBuffer()) });
  }
  if (ready.manifestUrl) {
    const response = await fetch(`${alpha.httpUrl}${ready.manifestUrl}`);
    expect(response.status).toBe(200);
    files.push({
      name: decodeURIComponent(ready.manifestUrl.split("/").pop() ?? "manifest.json"),
      bytes: Buffer.from(await response.arrayBuffer()),
    });
  }
  return files;
}

/** Drops files on an instance's Restore tab: one import, each file through the chunked upload, as the drop zone does. */
async function drop(
  target: PlayerOneInstance,
  client: GatewayClient,
  files: Array<{ name: string; bytes: Buffer }>,
): Promise<string> {
  const created = await client.request<{ importId: string }>("backup.import.create", {
    expectedBytes: files.reduce((sum, file) => sum + file.bytes.length, 0),
    source: "upload",
  });
  const auth = { authorization: `Bearer ${target.gatewayToken}` };
  for (const file of files) {
    const start = await fetch(`${target.httpUrl}/__jobs__/workspace-upload/start`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        totalBytes: file.bytes.length,
        target: { type: "backup-import", importId: created.importId, filename: file.name },
      }),
    });
    expect(start.status, await start.clone().text()).toBe(200);
    const { uploadId } = (await start.json()) as { uploadId: string };
    for (let offset = 0; offset < file.bytes.length; offset += CHUNK_BYTES) {
      const chunk = new Uint8Array(file.bytes.subarray(offset, offset + CHUNK_BYTES));
      const put = await fetch(
        `${target.httpUrl}/__jobs__/workspace-upload/chunk?uploadId=${uploadId}&offset=${offset}`,
        { method: "PUT", headers: { ...auth, "content-type": "application/octet-stream" }, body: chunk },
      );
      expect(put.status, await put.clone().text()).toBe(200);
    }
    const complete = await fetch(`${target.httpUrl}/__jobs__/workspace-upload/complete`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ uploadId }),
    });
    expect(complete.status, await complete.clone().text()).toBe(200);
  }
  await waitForImport(client, created.importId, ["staged"]);
  return created.importId;
}

describe("a full backup restored into a fresh instance by download and drop", () => {
  let pair: PlayerOneInstancePair;
  let alphaClient: GatewayClient;
  let betaClient: GatewayClient;
  let files: Array<{ name: string; bytes: Buffer }>;
  let importId: string;
  const agentId = `restore-e2e-${Date.now().toString(36)}`;
  let taskId: string;

  beforeAll(async () => {
    pair = await startPlayerOneInstancePair({
      names: ["restore-alpha", "restore-beta"],
      boot: "full",
      env: { PLAYER_ONE_SEED_USERNAME: OPERATOR, PLAYER_ONE_SEED_PASSWORD: PASSWORD, PLAYER_ONE_SKIP_CRON: "0" },
      startTimeoutMs: BOOT_TIMEOUT_MS,
    });
    await withGatewayLogs([pair.alpha, pair.beta], async () => await seedAlpha());
  }, BOOT_TIMEOUT_MS + STEP_TIMEOUT_MS);

  /** Past the first full boot's restart, sign in on both and seed alpha, then back it up. */
  async function seedAlpha(): Promise<void> {
    await Promise.all([waitForProvisionedAgent(pair.alpha), waitForProvisionedAgent(pair.beta)]);
    await Promise.all([waitForResponsiveInstance(pair.alpha), waitForResponsiveInstance(pair.beta)]);
    const signIn = async (instance: PlayerOneInstance) =>
      await connectSignedInOperator({
        target: instance,
        token: instance.gatewayToken, // secret-scan-ok: test credential plumbing
        username: OPERATOR,
        password: PASSWORD,
      });
    alphaClient = await signIn(pair.alpha);
    betaClient = await signIn(pair.beta);

    // Seed alpha: an agent of the operator's own and a scheduled task that runs.
    await alphaClient.request("agents.create", {
      name: agentId,
      workspace: playerOneWorkspaceDir(agentId, pair.alpha.env),
    });
    // The task names an agent both instances have. Without an agent id, cron
    // targets the default agent, `main`, which a tenant gets from its deploy
    // config (deploy/1p.json) and this harness's config never lists.
    const task = await alphaClient.request<{ id: string }>("cron.add", {
      name: TASK_NAME,
      enabled: true,
      agentId: "general",
      schedule: { kind: "every", everyMs: 3_600_000 },
      sessionTarget: "isolated",
      wakeMode: "next-sentry",
      payload: { kind: "agentTurn", message: "hello" },
      // Its answer stays in its own chat: no channel to deliver to on a fresh harness.
      delivery: { mode: "none" },
    });
    taskId = task.id;
    files = await backUpAndDownload(pair.alpha, alphaClient);
  }

  /** Every step's failure carries both gateways' stderr. */
  const logged =
    (step: () => Promise<void>): (() => Promise<void>) =>
    async () =>
      await withGatewayLogs([pair?.alpha, pair?.beta], step);

  afterAll(async () => {
    await Promise.allSettled([alphaClient?.stopAndWait(), betaClient?.stopAndWait()]);
    await pair?.stop();
  }, 120_000);

  it(
    "previews the drop as a full restore into a fresh instance, with nothing blocking",
    { timeout: STEP_TIMEOUT_MS },
    logged(async () => {
      importId = await drop(pair.beta, betaClient, files);
      await betaClient.request("backup.import.preview", { importId });
      const status = await waitForImport(betaClient, importId, ["previewed"]);
      expect(status.preview?.fullRestore).toBe(true);
      // A newly booted tenant is fresh: the census's boot defaults and nothing
      // else. The message carries what the check found, which a bare object
      // match leaves out of the report.
      expect(status.preview?.fresh, JSON.stringify(status.preview?.fresh)).toMatchObject({ fresh: true });
      expect(status.preview?.blockers, JSON.stringify(status.preview?.blockers)).toEqual([]);
      // Before the operator confirms, the review names the built-in items the
      // restore replaces: at least the Main contact list, which every instance
      // is seeded with. Engram's are never among them.
      const replaces = status.preview?.replacesBuiltIns;
      expect(replaces?.contactLists, JSON.stringify(replaces)).toEqual(["Main"]);
      expect(replaces?.agents ?? [], JSON.stringify(replaces)).not.toContain("Engram");
    }),
  );

  it(
    "applies in the background, stages the instance part and waits for the restart",
    { timeout: STEP_TIMEOUT_MS },
    logged(async () => {
      const plan = await betaClient.request<ImportPlanResponse>("backup.import.plan", {
        importId,
        resolution: EVERYTHING,
      });
      expect(plan.warnings.filter((warning) => warning.blocking)).toEqual([]);
      const answer = await betaClient.request<{ started: true }>("backup.import.apply", {
        importId,
        resolution: EVERYTHING,
        planDigest: plan.planDigest,
        reauth: REAUTH,
      });
      expect(answer).toEqual({ started: true });
      const status = await waitForImport(betaClient, importId, ["awaiting_restart"]);
      expect(status.status).toBe("awaiting_restart");
      expect(status.hold?.items).toContainEqual({ kind: "scheduledTask", id: taskId, name: TASK_NAME });
    }),
  );

  it(
    "finishes the restore on the restart, with alpha's agent and task on beta and the task paused",
    { timeout: STEP_TIMEOUT_MS },
    logged(async () => {
      await betaClient.stopAndWait();
      await pair.beta.restart({ startTimeoutMs: BOOT_TIMEOUT_MS });
      await waitForProvisionedAgent(pair.beta);
      betaClient = await connectSignedInOperator({
        target: pair.beta,
        token: pair.beta.gatewayToken, // secret-scan-ok: test credential plumbing
        username: OPERATOR,
        password: PASSWORD,
      });
      const status = await waitFor(
        `import ${importId} reconciled`,
        async () => await importStatus(betaClient, importId),
        (value) => value.phase === "done" || value.status === "failed" || value.status === "needs_attention",
      );
      expect(status.status, status.error ?? "").toBe("applied");

      const agents = await betaClient.request<{ agents?: Array<{ id?: string }> }>("agents.list");
      expect(agents.agents?.map((agent) => agent.id)).toContain(agentId);
      const task = (await cronJobs(betaClient)).find((job) => job.id === taskId);
      expect(task?.enabled).toBe(false);
    }),
  );

  it(
    "enables exactly the held items on Go live",
    { timeout: STEP_TIMEOUT_MS },
    logged(async () => {
      const answer = await betaClient.request<ImportGoLiveResponse>("backup.import.golive", { importId });
      expect(answer.enabled).toContainEqual({ kind: "scheduledTask", id: taskId, name: TASK_NAME });
      // Everything held was switched on: nothing the operator must switch on by hand.
      expect(answer.failed).toEqual([]);
      // Alpha has no plugins or hooks of its own, so nothing needs a restart to load.
      expect(answer.restarting).toBe(false);
      const task = (await cronJobs(betaClient)).find((job) => job.id === taskId);
      expect(task?.enabled).toBe(true);
      const again = await betaClient.request<ImportGoLiveResponse>("backup.import.golive", { importId });
      // Asked again, the hold is already released: nothing more is enabled, nothing failed, no restart.
      expect(again.enabled).toEqual([]);
      expect(again.failed).toEqual([]);
      expect(again.restarting).toBe(false);
      const status = await importStatus(betaClient, importId);
      expect(status.hold?.releasedAt).not.toBeNull();
      expect(status.checklist.find((item) => item.kind === "goLive")?.done).toBe(true);
    }),
  );

  it(
    "refuses a second full restore now that beta is in use, and merges it with Import chosen items",
    { timeout: STEP_TIMEOUT_MS },
    logged(async () => {
      const second = await drop(pair.beta, betaClient, files);
      await betaClient.request("backup.import.preview", { importId: second });
      const status = await waitForImport(betaClient, second, ["previewed"]);
      expect(status.preview?.blockers.map((blocker) => blocker.code)).toContain("not_fresh");
      await expect(
        betaClient.request("backup.import.plan", { importId: second, resolution: EVERYTHING }),
      ).rejects.toThrow(/not_fresh/);

      // Import chosen items keeps what is here on a clash, as the merge review sends it.
      const chosen: ImportResolutionV7 = {
        ...EVERYTHING,
        defaultCollision: "skip",
        selection: { mode: "all", except: ["instance:instance"] },
      };
      const plan = await betaClient.request<ImportPlanResponse>("backup.import.plan", {
        importId: second,
        resolution: chosen,
      });
      await betaClient.request("backup.import.apply", {
        importId: second,
        resolution: chosen,
        planDigest: plan.planDigest,
        reauth: REAUTH,
      });
      const merged = await waitForImport(betaClient, second, ["applied"]);
      expect(merged.status).toBe("applied");
      expect(merged.hold).toBeNull();
    }),
  );
});
