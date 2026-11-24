import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCronStore, saveCronStore } from "../cron/store.js";
import type { CronJob } from "../cron/types.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { creatorOriginOfSessionRow } from "../sessions/session-origin.js";
import type { PlayerOneMigration, PlayerOneMigrationLogger } from "./types.js";

// Every scheduled job an older build created takes the origin of whoever
// created it, once, on a host whose first pass is already marked as well: a
// job the operator set keeps acting as the operator, one a hook set stays
// outside, and one made in the dashboard's scheduler is the operator's.

vi.mock("../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-origin.js")>()),
  readSessionOrigin: () => undefined,
  readSessionLastTurnOrigin: () => undefined,
}));
vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  // No job here records the scheduled jobs of the turn that created it.
  readJobScheduledJobsForSession: () => undefined,
}));

const { createMessageOriginStampsMigration } = await import("./2026-11-13-message-origin-stamps.js");
const { createScheduledJobOriginsMigration } = await import("./2026-11-13-scheduled-job-origins.js");
const { preparePlayerOneMigrations, runPlayerOneMigrations } = await import("./index.js");
const { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } = await import("../agents/turn-origin.js");
const { turnOriginIsOperator } = await import("../agents/pins/turn-origin-is-operator.js");
const { resolveOperatorDeviceDenial } = await import("../agents/tools/policy/operator-devices.js");

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const OPERATOR_CHAT = "agent:main:main";
const HOOK_CHAT = "agent:main:hook:ingress";
const ROWS: Record<string, Record<string, unknown>> = {
  // The operator's: its row records the operator's origin (owner authority alone, or an earlier turn, records none).
  [OPERATOR_CHAT]: { sessionId: "s-main", ownerAuthority: true, messageOrigin: "operator" },
  [HOOK_CHAT]: { sessionId: "s-hook" },
};
const sourceOrigin = (sessionKey: string) => creatorOriginOfSessionRow(sessionKey, ROWS[sessionKey]);

let stateDir = "";
let cronStorePath = "";
const lines: string[] = [];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(line) };

async function boot(migrations: readonly PlayerOneMigration[]) {
  return runPlayerOneMigrations({ migrations, log, prepared: await preparePlayerOneMigrations({ migrations, log }) });
}
const secondPass = () => createScheduledJobOriginsMigration({ sourceOrigin, cronStorePath: () => cronStorePath });

function agentTurn(id: string, fields: Partial<CronJob>): CronJob {
  return {
    id,
    name: id,
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "cron", expr: "0 8 * * *" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "triage the inbox" },
    state: {},
    ...fields,
  } as CronJob;
}

async function storedOrigin(id: string): Promise<string | undefined> {
  const store = await loadCronStore(cronStorePath);
  return store.jobs.find((job) => job.id === id)?.payload.origin;
}

/** The job's isolated run, as `cron/isolated-agent/run.ts` starts it: its creator's origin, else `cron`. */
function scheduledRun(origin: string | undefined): string {
  const runId = `run-${Math.random().toString(16).slice(2)}`;
  holdRunTurnOrigin(
    runId,
    readTurnOrigin({
      sessionKey: "agent:main:cron:job",
      trigger: "cron",
      messageOrigin: origin ?? "cron",
      senderIsOwner: true,
    } as never),
  );
  return runId;
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "scheduled-job-origins-"));
  cronStorePath = path.join(stateDir, "cron", "jobs.json");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  claimGatewayProcessOwnership();
  lines.length = 0;
});

afterEach(() => {
  resetRunTurnOriginsForTest();
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closePlayerOneDb();
  delete process.env.PLAYER_ONE_STATE_DIR;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("stamping every scheduled job an older build created", () => {
  it("runs on a host whose first pass is marked: the operator's scheduled job keeps pins and devices", async () => {
    await saveCronStore(cronStorePath, {
      version: 1,
      jobs: [
        agentTurn("email-triage", { sessionKey: OPERATOR_CHAT }),
        agentTurn("from-hook", { sessionKey: HOOK_CHAT }),
      ],
    });
    // The host ran the first pass with nothing it could stamp, as mai did: marked, jobs untouched.
    const first = await boot([
      createMessageOriginStampsMigration({ sourceOrigin: () => undefined, cronStorePath: () => cronStorePath }),
    ]);
    expect(first.results[0]?.outcome).toBe("adopted");
    expect(await storedOrigin("email-triage")).toBeUndefined();

    const second = await boot([secondPass()]);

    expect(second.results[0]?.outcome).not.toBe("failed");
    expect(await storedOrigin("email-triage")).toBe("operator");
    const run = scheduledRun(await storedOrigin("email-triage"));
    expect(turnOriginIsOperator(run)).toBe(true);
    expect(resolveOperatorDeviceDenial({ sessionKey: "agent:main:cron:job", runId: run })).toBeUndefined();
  });

  it("leaves a job a hook's chat set, which records nothing, outside", async () => {
    await saveCronStore(cronStorePath, { version: 1, jobs: [agentTurn("from-hook", { sessionKey: HOOK_CHAT })] });

    await boot([secondPass()]);

    expect(await storedOrigin("from-hook")).toBeUndefined();
    expect(turnOriginIsOperator(scheduledRun(undefined))).toBe(false);
  });

  it("gives a job the dashboard's scheduler made, with no session of its own, the operator's origin", async () => {
    await saveCronStore(cronStorePath, {
      version: 1,
      jobs: [agentTurn("from-scheduler", { createdBy: { provider: "webchat", senderId: "webchat-ui" } })],
    });

    await boot([secondPass()]);

    expect(await storedOrigin("from-scheduler")).toBe("operator");
  });

  it("is idempotent: a job already stamped is left as it is, and a second boot changes nothing", async () => {
    await saveCronStore(cronStorePath, {
      version: 1,
      jobs: [
        agentTurn("stamped", {
          sessionKey: OPERATOR_CHAT,
          payload: { kind: "agentTurn", message: "x", origin: "hook" },
        }),
        agentTurn("unstamped", { sessionKey: OPERATOR_CHAT }),
      ],
    });
    const step = secondPass();
    await step.prepare!({ log });
    await step.prepare!({ log });

    expect(await storedOrigin("stamped")).toBe("hook");
    expect(await storedOrigin("unstamped")).toBe("operator");

    await boot([secondPass()]);
    const again = await boot([secondPass()]);
    expect(again.results[0]?.outcome).toBe("already-marked");
  });
});
