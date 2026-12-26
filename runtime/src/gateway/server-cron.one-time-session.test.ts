import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { oneTimeCronJobOwnsSession } from "./server-cron.js";

const NOW = Date.parse("2026-02-06T10:05:00.000Z");
const DUE = NOW - 300_000;
const LATER = NOW + 3_600_000;
const AT = { kind: "at", at: new Date(DUE).toISOString() };
const AT_LATER = { kind: "at", at: new Date(LATER).toISOString() };
const EVERY = { kind: "every", everyMs: 60_000 };

function job(
  id: string,
  state: Record<string, unknown>,
  { schedule = AT as Record<string, unknown>, sessionTarget = "isolated", enabled = true } = {},
) {
  return {
    id,
    name: id,
    enabled,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule,
    sessionTarget,
    wakeMode: "now",
    payload: sessionTarget === "main" ? { kind: "systemEvent", text: "go" } : { kind: "agentTurn", message: "go" },
    state,
  };
}

// The jobs as a gateway that stopped mid-run leaves them.
const JOBS = [
  job("due", { nextRunAtMs: DUE, runningAtMs: DUE }),
  job("acted", { nextRunAtMs: DUE, runningAtMs: DUE, actedAtMs: DUE + 1 }),
  job("off-acted", { actedAtMs: DUE + 1 }, { enabled: false }),
  job("main-due", { nextRunAtMs: DUE, runningAtMs: DUE }, { sessionTarget: "main" }),
  job("off-run-now", { nextRunAtMs: DUE, runningAtMs: DUE }, { enabled: false }),
  job("later-run-now", { nextRunAtMs: LATER, runningAtMs: DUE }, { schedule: AT_LATER }),
  job("done", { lastRunAtMs: DUE, lastStatus: "ok" }, { enabled: false }),
  job("every", { nextRunAtMs: DUE, runningAtMs: DUE }, { schedule: EVERY }),
];

// After a restart, the scheduler decides about a one-time job's own session when it acts on the job as it starts;
// every other session is resumed.
describe("oneTimeCronJobOwnsSession", () => {
  let dir = "";
  let cfg: PlayerOneConfig;

  beforeEach(() => {
    vi.stubEnv("PLAYER_ONE_SKIP_CRON", "");
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-owns-session-"));
    const store = path.join(dir, "jobs.json");
    fs.writeFileSync(store, JSON.stringify({ version: 1, jobs: JOBS }));
    cfg = { cron: { store } } as PlayerOneConfig;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["a job that is due", "agent:main:cron:due", true],
    ["a job that is due, by its run's key", "agent:main:cron:due:run:session-1", true],
    ["a job that had acted", "agent:main:cron:acted", true],
    ["a switched-off job that had acted", "agent:main:cron:off-acted", true],
    ["a main job that ran in a session of its own", "agent:main:cron:main-due", true],
    ["a switched-off job run by hand that had not acted", "agent:main:cron:off-run-now", false],
    ["a job run by hand before its time", "agent:main:cron:later-run-now", false],
    ["a job already recorded as done", "agent:main:cron:done", false],
    ["a recurring job", "agent:main:cron:every", false],
    ["a helper below a one-time job", "agent:main:cron:due:subagent:child-1", false],
    ["an ordinary chat", "agent:main:main", false],
    ["a job that is gone", "agent:main:cron:unknown", false],
  ])("%s: %s is %s", async (_, sessionKey, owns) => {
    expect(await oneTimeCronJobOwnsSession(cfg, sessionKey, NOW)).toBe(owns);
  });

  it.each(["agent:main:cron:due", "agent:main:cron:acted"])("is false for %s with the scheduler off", async (key) => {
    const off = { cron: { ...cfg.cron, enabled: false } } as PlayerOneConfig;
    expect(await oneTimeCronJobOwnsSession(off, key, NOW)).toBe(false);
    vi.stubEnv("PLAYER_ONE_SKIP_CRON", "1");
    expect(await oneTimeCronJobOwnsSession(cfg, key, NOW)).toBe(false);
  });
});
