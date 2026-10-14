/**
 * The records the taskless-run watchdog now reads before the transcript's age
 * (#577), read for real: the gateway's run markers in active-runs.json and the
 * run end the session store keeps from the run's lifecycle.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionStore } from "../../config/sessions.js";
import { beginGatewayInstance, markRunActive, markRunEnded, readSessionRunRecord } from "../../gateway/active-runs.js";
import { sessionRunEnd } from "../model/coordination-context.js";
import { coordinatorRunState } from "./health-check.js";

const SESSION_KEY = "agent:coordinator:subagent:job-0a577-run-1";

let stateDir: string;
let previousStateDir: string | undefined;

function storePath(): string {
  return path.join(stateDir, "agents", "coordinator", "sessions", "sessions.json");
}

function seedMarkers(markers: Array<Record<string, unknown>>): void {
  fs.writeFileSync(path.join(stateDir, "active-runs.json"), JSON.stringify(markers));
}

function readMarkers(): Array<Record<string, unknown>> {
  return JSON.parse(fs.readFileSync(path.join(stateDir, "active-runs.json"), "utf-8")) as Array<
    Record<string, unknown>
  >;
}

async function recordEnd(status: string, endedAt: number): Promise<void> {
  await SessionStore.upsert(storePath(), SESSION_KEY, {
    sessionId: "coordinator-session",
    updatedAt: endedAt,
    status,
    startedAt: endedAt - 1_000,
    endedAt,
  } as never);
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "coordinator-run-record-"));
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  beginGatewayInstance();
});

afterEach(() => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the gateway's run marker for a session", () => {
  it("reads running while this process has the run in flight, and nothing once it ends", () => {
    markRunActive({ sessionKey: SESSION_KEY, runId: "run-a" });
    expect(readSessionRunRecord(SESSION_KEY)).toEqual({ state: "running", startedAt: expect.any(Number) });

    markRunEnded({ runId: "run-a" });
    expect(readSessionRunRecord(SESSION_KEY)).toBeNull();
  });

  it("reads interrupted for a marker an earlier instance left, or one the drain stamped", () => {
    seedMarkers([{ sessionKey: SESSION_KEY, runId: "run-old", instanceId: "previous-gateway", startedAt: 1_000 }]);
    expect(readSessionRunRecord(SESSION_KEY)).toEqual({ state: "interrupted", interruptedAt: 1_000 });

    seedMarkers([]);
    markRunActive({ sessionKey: SESSION_KEY, runId: "run-b" });
    seedMarkers(readMarkers().map((marker) => ({ ...marker, interruptedAt: 5_000 })));
    expect(readSessionRunRecord(SESSION_KEY)).toEqual({ state: "interrupted", interruptedAt: 5_000 });
  });
});

describe("the run end the session store keeps", () => {
  it("is the terminal status and its time, and nothing while the run is recorded as running", async () => {
    await recordEnd("done", 50_000);
    expect(sessionRunEnd(SESSION_KEY)).toEqual({ status: "done", endedAt: 50_000 });

    await recordEnd("running", 60_000);
    expect(sessionRunEnd(SESSION_KEY)).toBeNull();
  });
});

describe("coordinatorRunState", () => {
  it("reads a running marker as stopped once the session has recorded an end after it began", async () => {
    markRunActive({ sessionKey: SESSION_KEY, runId: "run-c" });
    const startedAt = (readSessionRunRecord(SESSION_KEY) as { startedAt: number }).startedAt;
    expect(coordinatorRunState(SESSION_KEY, startedAt - 60_000)).toBe("running");

    await recordEnd("done", startedAt + 1_000);
    expect(coordinatorRunState(SESSION_KEY, startedAt - 60_000)).toBe("stopped");
  });

  it("ignores an end from before this job run began, and says nothing with no record at all", async () => {
    expect(coordinatorRunState(SESSION_KEY, 100_000)).toBeNull();

    await recordEnd("done", 90_000);
    expect(coordinatorRunState(SESSION_KEY, 100_000)).toBeNull();
    expect(coordinatorRunState(SESSION_KEY, 80_000)).toBe("stopped");
  });
});
