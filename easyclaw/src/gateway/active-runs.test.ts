import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const systemEntryMocks = vi.hoisted(() => ({
  appendSystemEntry: vi.fn(() => ({ ok: true })),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true })),
}));

vi.mock("./system-entry.js", () => systemEntryMocks);

import {
  countActiveAgentsForInstance,
  markRunActive,
  surfaceInterruptedRun,
} from "./active-runs.js";

let stateDir: string;
let previousStateDir: string | undefined;

function seedInterruptedRun(sessionKey: string): void {
  fs.writeFileSync(
    path.join(stateDir, "active-runs.json"),
    JSON.stringify([
      {
        sessionKey,
        runId: "interrupted-run",
        instanceId: "previous-gateway",
        startedAt: 123,
      },
    ]),
  );
}

beforeEach(() => {
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-active-runs-"));
  process.env.OPENCLAW_STATE_DIR = stateDir;
  systemEntryMocks.appendSystemEntry.mockClear();
  systemEntryMocks.appendSystemEntryInSessionLane.mockClear();
});

afterEach(() => {
  if (previousStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("countActiveAgentsForInstance", () => {
  it("counts distinct running agents and ignores stale gateway runs", () => {
    expect(
      countActiveAgentsForInstance(
        [
          { sessionKey: "agent:researcher:main", instanceId: "current" },
          { sessionKey: "agent:researcher:subagent:one", instanceId: "current" },
          { sessionKey: "agent:writer:main", instanceId: "current" },
          { sessionKey: "agent:old:main", instanceId: "previous" },
        ],
        "current",
      ),
    ).toBe(2);
  });

  it("treats a legacy unscoped run as the main agent", () => {
    expect(
      countActiveAgentsForInstance([{ sessionKey: "main", instanceId: "current" }], "current"),
    ).toBe(1);
  });
});

describe("gateway restart notices", () => {
  it("appends synchronously when surfaced before dispatch", () => {
    const sessionKey = "agent:main:main";
    seedInterruptedRun(sessionKey);

    surfaceInterruptedRun(sessionKey);

    expect(systemEntryMocks.appendSystemEntry).toHaveBeenCalledOnce();
    expect(systemEntryMocks.appendSystemEntryInSessionLane).not.toHaveBeenCalled();
  });

  it("queues the lifecycle fallback behind the active session run", () => {
    const sessionKey = "agent:main:main";
    seedInterruptedRun(sessionKey);

    markRunActive({ sessionKey, runId: "current-run" });

    expect(systemEntryMocks.appendSystemEntry).not.toHaveBeenCalled();
    expect(systemEntryMocks.appendSystemEntryInSessionLane).toHaveBeenCalledOnce();
    expect(systemEntryMocks.appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey,
        type: "gateway-restart",
        idempotencyKey: "interrupted-run:gateway-restart",
      }),
    );
  });
});
