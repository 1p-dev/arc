import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import { createProject, linkEntity } from "../../plugin/src/projects.js";
import { sessionIndexSetProjectId } from "../../plugin/src/session-index.js";
import {
  buildProjectContextSearchScope,
  projectScopeIncludesFlow,
  projectScopeIncludesRuntimeHit,
} from "../../plugin/src/tools/context-search.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "projects-context-search-"));
  setDbPathForTests(join(directory, "orchestration.db"));
  setEasyDbPathForTests(join(directory, "easy.db"));
});

afterEach(() => {
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("agent context_search project scope", () => {
  it("builds one membership snapshot for every entity-backed search provider", () => {
    const project = createProject({ name: "Search Scope" });
    linkEntity("agent", "agent-a", project.id);
    linkEntity("workspace", "workspace-a", project.id);
    linkEntity("job", "job-a", project.id);
    linkEntity("flow", "workspace-a::flow-a", project.id);
    sessionIndexSetProjectId("agent:main:aa:scope", project.id);

    const scope = buildProjectContextSearchScope(project.id);
    expect(scope.projectId).toBe(project.id);
    expect(scope.agents).toContain("agent-a");
    expect(scope.workspaces).toEqual(new Set(["workspace-a"]));
    expect(scope.jobs).toEqual(new Set(["job-a"]));
    expect(scope.sessions).toEqual(new Set(["agent:main:aa:scope"]));
    expect(scope.flows).toEqual(new Set(["workspace-a::flow-a"]));
  });

  it("filters authored flows, runtime triggers, and providers by their owning project", () => {
    const project = createProject({ name: "Runtime Scope" });
    linkEntity("workspace", "workspace-a", project.id);
    linkEntity("flow", "workspace-a::flow-a", project.id);
    const scope = buildProjectContextSearchScope(project.id);

    expect(projectScopeIncludesFlow(scope, "workspace-a", "flow-a")).toBe(true);
    expect(projectScopeIncludesFlow(scope, "workspace-b", "flow-a")).toBe(false);
    expect(projectScopeIncludesFlow(scope, undefined, "flow-a")).toBe(false);
    expect(projectScopeIncludesRuntimeHit(scope, {
      kind: "provider",
      id: "provider-a",
      name: "Provider A",
      workspaceId: "workspace-a",
      providerKind: "webhook",
      state: "active",
      description: "",
      lastError: null,
      score: 1,
    })).toBe(true);
    expect(projectScopeIncludesRuntimeHit(scope, {
      kind: "trigger",
      id: "trigger-b",
      flowName: "flow-b",
      workspaceId: "workspace-a",
      triggerType: "event",
      state: "active",
      fireCount: 0,
      lastError: null,
      binding: "event.test",
      score: 1,
    })).toBe(false);
  });
});
