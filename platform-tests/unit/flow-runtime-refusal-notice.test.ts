import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { createRun, listEvents } from "../../runtime/src/flowdown/store/runs.js";
import {
  clearFlowRuntimeHealingHostForTests,
  registerFlowRuntimeHealingHost,
} from "../../runtime/src/flowdown/runtime/healing-host.js";

// #599. A caller-input refusal is not something healing can repair: the target
// chat does not exist, and no rewrite of the artifact brings it back. So the
// bridge records the refusal, healing declines, and the operator is told once.
//
// This is the test the decline half did not have. It exercises the real path --
// the BRIDGE records, HEALING reads -- rather than asserting the two halves
// separately, because a recorder nobody reads and a reader nothing feeds both
// pass in isolation.

// The operator notice arrives through the registered healing host now, not a
// module double of askHuman.js: healing stopped importing it when the api was
// inverted onto the slot, so a vi.mock there would sit inert and this test
// would pass without the notice ever being produced.
const notices: string[] = [];

const { requestFlowRunHealing } = await import("../../runtime/src/flowdown/runtime/healing.js");
const { recordCallerInputRefusalForTests } = await import("../../runtime/src/flowdown/runtime/local-bridge.js");

let tmpDir: string;

beforeEach(() => {
  notices.length = 0;
  clearFlowRuntimeHealingHostForTests();
  registerFlowRuntimeHealingHost({
    createSubagentBackend: () => {
      throw new Error("no healing pass should be started for a caller-input refusal");
    },
    notifyOperator: async (message: string) => {
      notices.push(message);
    },
    warn: () => {},
  });
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-refusal-notice-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "1p.db"));
});

afterEach(() => {
  clearFlowRuntimeHealingHostForTests();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function createTestRun() {
  return createRun({
    flowName: "refusal-notice-test",
    flowPath: "/tmp/refusal-notice-test/FLOW.md",
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "main",
    sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
    workspaceId: "ws_test",
    projectId: "project_test",
  });
}

describe("a caller-input refusal (#599)", () => {
  it("declines healing, records the refusal, and tells the operator once", async () => {
    const run = createTestRun();
    // The bridge's own recorder, not a stand-in: this is the half that had no
    // automated coverage at all.
    recordCallerInputRefusalForTests(run.id, {
      error: "session_target_not_found",
      message: "target chat does not exist",
    });

    await requestFlowRunHealing({ runId: run.id, reason: "artifact_failed" });

    const kinds = listEvents({ runId: run.id }).map((event) => event.kind);
    expect(kinds).toContain("runtime_refused");
    expect(kinds).not.toContain("healing_requested");

    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("session_target_not_found");
    expect(notices[0]).toContain(run.id);
    // The bridge's message is a fragment with no trailing stop, and this notice
    // reached a real operator reading "does not exist No healing pass was run".
    expect(notices[0]).toContain("target chat does not exist. No healing pass");
    expect(notices[0]).not.toMatch(/exist No healing/);
  });

  it("does not double the stop when the message already ends in one", async () => {
    const run = createTestRun();
    recordCallerInputRefusalForTests(run.id, {
      error: "session_target_not_found",
      message: "target chat does not exist.",
    });

    await requestFlowRunHealing({ runId: run.id, reason: "artifact_failed" });

    expect(notices[0]).toContain("target chat does not exist. No healing pass");
    expect(notices[0]).not.toContain("exist.. No healing");
  });

  it("notifies once per run, not once per failure", async () => {
    const run = createTestRun();
    recordCallerInputRefusalForTests(run.id, {
      error: "session_target_not_found",
      message: "target chat does not exist",
    });

    await requestFlowRunHealing({ runId: run.id, reason: "artifact_failed" });
    await requestFlowRunHealing({ runId: run.id, reason: "artifact_failed" });

    expect(notices).toHaveLength(1);
  });

  it("leaves an ordinary failure on the healing path, which is the inversion that must not move", async () => {
    const run = createTestRun();
    // No refusal recorded: an internal fault, which healing CAN act on.
    await requestFlowRunHealing({ runId: run.id, reason: "artifact_failed" });

    const kinds = listEvents({ runId: run.id }).map((event) => event.kind);
    expect(kinds).toContain("healing_requested");
    expect(kinds).not.toContain("runtime_refused");
    expect(notices).toHaveLength(0);
  });
});
