import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { originOfCronCreator } from "../cron/origin-migration.js";
import { loadCronStore, saveCronStore } from "../cron/store.js";
import type { CronJob } from "../cron/types.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { creatorOriginOfSessionRow } from "../sessions/session-origin.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import type { PlayerOneMigration, PlayerOneMigrationLogger } from "./types.js";

// The jobs the earlier passes could not source take the origin their
// recorded creator names: the operator's own dashboard is the operator's, a
// group's channel sender a contact's. Any other channel sender's job is left
// for its run, which asks the owner check with the channel plugins loaded. A
// job that records neither stays outside.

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

const { createScheduledJobOriginsMigration } = await import("./2026-11-13-scheduled-job-origins.js");
const { createMessageOriginStampsMigration } = await import("./2026-11-13-message-origin-stamps.js");
const { SCHEDULED_JOB_CREATOR_ORIGINS_MIGRATION_ID } = await import("./2026-11-13-scheduled-job-creator-origins.js");
const { preparePlayerOneMigrations, runPlayerOneMigrations } = await import("./index.js");

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
// An operator `aa` chat whose row exists but records no origin, no last turn and no owner stamp.
const OPERATOR_AA_CHAT = "agent:main:aa:fc1022ff-3975-451c-839e-18c91f2ee575";
const TELEGRAM_CHAT = "agent:main:telegram:direct:555";
const ROWS: Record<string, Record<string, unknown>> = {
  [OPERATOR_AA_CHAT]: { sessionId: "s-aa" },
  [TELEGRAM_CHAT]: { sessionId: "s-tg" },
};

let stateDir = "";
let cronStorePath = "";
const log: PlayerOneMigrationLogger = { info: () => {}, warn: () => {} };
const deps = () => ({
  sourceOrigin: (sessionKey: string) => creatorOriginOfSessionRow(sessionKey, ROWS[sessionKey]),
  cronStorePath: () => cronStorePath,
});
const creatorPass = () => createScheduledJobOriginsMigration(deps(), SCHEDULED_JOB_CREATOR_ORIGINS_MIGRATION_ID);

async function boot(migrations: readonly PlayerOneMigration[]) {
  return runPlayerOneMigrations({ migrations, log, prepared: await preparePlayerOneMigrations({ migrations, log }) });
}

async function storedOrigin(id: string): Promise<string | null | undefined> {
  const store = await loadCronStore(cronStorePath);
  return store.jobs.find((job) => job.id === id)?.payload.origin;
}

/** Mai's two jobs as `~/.1p/cron/jobs.json` holds them, and a contact's. */
const JOBS = [
  {
    id: "d51b7ff4-c12f-44af-877a-c78301d7b495",
    name: "Daily Good News Briefing",
    agentId: "main",
    enabled: true,
    createdAtMs: 1774559443816,
    updatedAtMs: 1794555080178,
    sessionKey: OPERATOR_AA_CHAT,
    createdBy: { provider: "webchat", senderId: "operator" },
    schedule: { kind: "cron", expr: "0 8 * * *" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "good news", origin: null },
    delivery: { mode: "announce", channel: "telegram", to: "100" },
    state: {},
  },
  {
    id: "756f4377-f8a0-448f-8ae9-db2778b28ef1",
    name: "Claude Code Report Watcher",
    agentId: "main",
    enabled: true,
    createdAtMs: 1779461647928,
    updatedAtMs: 1781601229478,
    sessionKey: null,
    createdBy: null,
    schedule: { kind: "every", everyMs: 3_600_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "watch", origin: null },
    delivery: { mode: "none", channel: "last" },
    state: {},
  },
  {
    id: "from-a-contact",
    name: "A contact's reminder",
    agentId: "main",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    sessionKey: TELEGRAM_CHAT,
    createdBy: { provider: "telegram", senderId: "555" },
    schedule: { kind: "every", everyMs: 3_600_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "remind me" },
    state: {},
  },
] as unknown as CronJob[];

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "scheduled-job-creator-origins-"));
  cronStorePath = path.join(stateDir, "cron", "jobs.json");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  claimGatewayProcessOwnership();
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closePlayerOneDb();
  delete process.env.PLAYER_ONE_STATE_DIR;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("stamping the jobs the earlier passes could not source, from their recorded creator", () => {
  it("runs on a host that marked both earlier passes: mai's briefing becomes the operator's, the watcher stays outside and a channel sender's is left for its run", async () => {
    await saveCronStore(cronStorePath, { version: 1, jobs: JOBS });
    // Both earlier passes marked, as on mai, where they sourced neither job.
    const markedAsOnMai = (id: string): PlayerOneMigration => ({
      id,
      introducedIn: "4.0.25",
      kind: "boot-once",
      run: () => {},
      verify: () => true,
    });
    await boot([
      markedAsOnMai(createMessageOriginStampsMigration().id),
      markedAsOnMai(createScheduledJobOriginsMigration().id),
    ]);
    expect(await storedOrigin("d51b7ff4-c12f-44af-877a-c78301d7b495")).toBeNull();

    const result = await boot([creatorPass()]);

    expect(result.results[0]?.outcome).not.toBe("failed");
    expect(await storedOrigin("d51b7ff4-c12f-44af-877a-c78301d7b495")).toBe("operator");
    expect(await storedOrigin("756f4377-f8a0-448f-8ae9-db2778b28ef1")).toBeNull();
    expect(await storedOrigin("from-a-contact")).toBeUndefined();
  });

  it("is idempotent: a second boot is already marked and a stamped job is left as it is", async () => {
    await saveCronStore(cronStorePath, { version: 1, jobs: JOBS });
    await boot([creatorPass()]);
    const again = await boot([creatorPass()]);

    expect(again.results[0]?.outcome).toBe("already-marked");
    expect(await storedOrigin("d51b7ff4-c12f-44af-877a-c78301d7b495")).toBe("operator");
  });
});

describe("a job a channel sender created, before the channel plugins load", () => {
  const OWNER = "777";
  const channelJob = (id: string, sessionKey: string, senderId: string) =>
    ({
      ...JOBS[2],
      id,
      sessionKey,
      createdBy: { provider: "telegram", senderId },
      payload: { kind: "agentTurn", message: "remind me" },
    }) as unknown as CronJob;

  beforeEach(() => {
    // Migrations run before the channel plugins load: no owner list can be read.
    setActivePluginRegistry(createTestRegistry());
  });

  it("is left unstamped from a direct chat, owner or not, for its run to decide, and a contact's from a group", async () => {
    await saveCronStore(cronStorePath, {
      version: 1,
      jobs: [
        channelJob("owner-dm", "agent:main:telegram:direct:777", OWNER),
        channelJob("other-dm", "agent:main:telegram:direct:555", "555"),
        channelJob("owner-in-group", "agent:main:telegram:group:-100123", OWNER),
      ],
    });

    const result = await boot([creatorPass()]);

    expect(result.results[0]?.outcome).not.toBe("failed");
    expect(await storedOrigin("owner-dm")).toBeUndefined();
    expect(await storedOrigin("other-dm")).toBeUndefined();
    expect(await storedOrigin("owner-in-group")).toBe("contact");
  });
});

describe("the origin a job's recorded creator names, which a run reads where the job has no stamp", () => {
  it("is the operator's for the operator's own dashboard, a contact's for a channel's sender, and none otherwise", () => {
    expect(originOfCronCreator({ provider: "webchat", senderId: "operator" })).toBe("operator");
    expect(originOfCronCreator({ provider: "webchat", senderId: "webchat-ui" })).toBe("operator");
    expect(originOfCronCreator({ provider: "telegram", senderId: "555" })).toBe("contact");
    expect(originOfCronCreator({ provider: "webchat", senderId: "visitor-1" })).toBeUndefined();
    expect(originOfCronCreator(null)).toBeUndefined();
  });
});
