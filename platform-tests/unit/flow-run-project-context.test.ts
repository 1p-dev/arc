import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { resolveRunProjectId } from "../../runtime/src/flowdown/runtime/artifact-runner.js";
import { createRun, getRun } from "../../runtime/src/flowdown/store/runs.js";
import {
  DEFAULT_PROJECT_ID,
  createProject,
  flowProjectEntityId,
  setEntityProjects,
} from "player-one/plugin-sdk/projects";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "flow-run-project-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("Flowdown run project context", () => {
  it("derives a single membership, requires a trigger for multi-project flows, and persists it", () => {
    const one = createProject({ name: "Flow one" });
    const two = createProject({ name: "Flow two" });
    const entityId = flowProjectEntityId("workspace", "demo-flow");
    setEntityProjects("flow", entityId, [one.id]);
    const base = {
      workspaceId: "workspace",
      flowName: "demo-flow",
      artifact: { command: process.execPath },
    };
    expect(resolveRunProjectId(base)).toBe(one.id);
    setEntityProjects("flow", entityId, [one.id, two.id]);
    expect(() => resolveRunProjectId(base)).toThrow("flow_run_project_required");
    expect(resolveRunProjectId({ ...base, projectId: two.id })).toBe(two.id);
    expect(resolveRunProjectId({ ...base, projectId: DEFAULT_PROJECT_ID })).toBe(DEFAULT_PROJECT_ID);

    const parent = createRun({
      flowName: "demo-flow",
      flowPath: "FLOW.md",
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
      agentId: "main",
      sessionId: "flow:test:parent",
      workspaceId: "workspace",
      projectId: two.id,
    });
    expect(getRun(parent.id)?.projectId).toBe(two.id);
    expect(resolveRunProjectId({ ...base, parentRunId: parent.id })).toBe(two.id);
    expect(() => resolveRunProjectId({ ...base, parentRunId: parent.id, projectId: one.id }))
      .toThrow("child_flow_project_mismatch");
  });
});
