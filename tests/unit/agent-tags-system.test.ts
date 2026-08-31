import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import { getAgentTags, setAgentTags, syncSystemAgentProjectPolicy } from "../../easyclaw/src/agents/tags/store.js";
import {
  DEFAULT_PROJECT_ID,
  bulkMembership,
  createProject,
  getProject,
  setSystemAgentIds,
} from "easy/plugin-sdk/projects";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "easy-system-tags-"));
  setDbPathForTests(join(directory, "orchestration.db"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("System agent policy", () => {
  it("repairs the canonical System tag for every required built-in agent", () => {
    getDb();
    for (const agentId of ["coordinator", "flowdown-compiler", "engram", "passthrough"]) {
      expect(getAgentTags(agentId)).toContain("System");
    }
  });

  it("locks System membership and reserves the tag from ordinary agents", () => {
    getDb();
    expect(() => setAgentTags("coordinator", ["Management"]))
      .toThrow("system_tag_required");
    expect(() => setAgentTags("ordinary-agent", ["System"]))
      .toThrow("system_tag_reserved");
    expect(() => setAgentTags("engram", ["System", "Management"]))
      .toThrow("protected_system_agent");
    expect(setAgentTags("coordinator", ["system", "Management", "management"]))
      .toEqual(["System", "management"]);
    expect(getAgentTags("coordinator")).toEqual(["System", "management"]);
  });

  it("syncs System agents and passthrough into every project and keeps engram in Default", () => {
    getDb();
    const project = createProject({ name: "Launch" });
    syncSystemAgentProjectPolicy();

    const membership = bulkMembership("agent");
    for (const agentId of ["main", "coordinator", "flowdown-compiler", "passthrough"]) {
      expect(membership[agentId]).toEqual([DEFAULT_PROJECT_ID, project.id]);
    }
    expect(membership.engram).toEqual([DEFAULT_PROJECT_ID]);
    expect(getProject(project.id)?.counts.agent).toBe(5);
    expect(getProject(DEFAULT_PROJECT_ID)?.counts.agent).toBe(6);
  });
});
