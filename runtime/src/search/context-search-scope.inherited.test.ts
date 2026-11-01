import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearContextConnectionsServiceForTests,
  getContextConnectionsService,
} from "../context-connections/default-service.js";
import { addProjectSources, listSources, removeProjectSources } from "../context-sources/service.js";
import { createManualFoldSource, listProjectFoldSources } from "../context-sources/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { setKnowledgeSetting } from "../projects/knowledge-settings.js";
import { createProject, listLinksForProject, setProjectLink, setSystemAgentIds } from "../projects/store.js";
import { buildProjectContextSearchScope, resolveContextSearchSources } from "./context-search-scope.js";
import {
  buildProjectSourceManagementSnapshot,
  handleAddDefaults,
  handleRemoveDefaults,
  handleSetDefaults,
} from "./context-search-sources.js";

/**
 * Hostile cases for project parents in the search scope
 * (planning/projects/project-parents.md C5): a child searches what its parent
 * and grandparent pass on, but nothing it does ever writes their edges into
 * its own rows, and its management listing stays its own.
 */

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "search-scope-inherited-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  vi.stubEnv("WORKSPACE_BASE_PATH", join(directory, "workspaces"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  setSystemAgentIds([]);
  clearContextConnectionsServiceForTests();
});

afterEach(() => {
  clearContextConnectionsServiceForTests();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

let foldProjectCounter = 0;
function source(id: string): string {
  foldProjectCounter += 1;
  createManualFoldSource({
    id,
    name: id,
    endpointUrl: "https://fold.example.test",
    foldProjectId: `00000000-0000-4000-8000-${String(foldProjectCounter).padStart(12, "0")}`,
    config: { slug: id.replace("fold:", "") },
  });
  return id;
}

function tree() {
  const g1 = createProject({ name: "Northwind Holding" });
  const europe = createProject({ name: "Europe", parentId: g1.id });
  const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
  listSources();
  addProjectSources(g1.id, [source("fold:group")]);
  addProjectSources(europe.id, [source("fold:europe")]);
  addProjectSources(acme.id, [source("fold:acme")]);
  source("fold:spare");
  return { g1, europe, acme };
}

function edges(projectId: string): string[] {
  return listProjectFoldSources(projectId).map((edge) => edge.sourceId);
}

describe("project parents in the search scope", () => {
  it("search input carries inherited Fold sources with depth, nearest first", () => {
    const { g1, europe, acme } = tree();
    const scope = buildProjectContextSearchScope(acme.id, "main");
    expect(scope.directFoldSourceIds).toEqual(["fold:acme"]);
    expect(scope.projectSourceBindings).toEqual([
      { sourceId: "fold:acme", relation: "direct" },
      { sourceId: "fold:europe", relation: "inherited", depth: 1, fromProjectId: europe.id },
      { sourceId: "fold:group", relation: "inherited", depth: 2, fromProjectId: g1.id },
    ]);
    const resolution = resolveContextSearchSources("main", listSources(), scope, { kind: "automatic" });
    expect(resolution.allowedSourceIds).toEqual(["fold:acme", "fold:europe", "fold:group"]);
    expect(resolution.provenance["fold:group"]).toMatchObject({ projectRelation: "inherited", fromProjectId: g1.id });

    // Europe stops passing G1's source on: Acme's next search no longer has it.
    setKnowledgeSetting({ projectId: europe.id, itemType: "source", itemId: "fold:group", passOn: false });
    expect(
      resolveContextSearchSources("main", listSources(), buildProjectContextSearchScope(acme.id, "main"), {
        kind: "automatic",
      }).allowedSourceIds,
    ).toEqual(["fold:acme", "fold:europe"]);
  });

  it("the sources management listing stays direct", () => {
    const { acme } = tree();
    const snapshot = buildProjectSourceManagementSnapshot("main", acme.id);
    expect(snapshot.selectedSourceIds).toEqual(["fold:acme"]);
    expect(snapshot.visible.provenance["fold:europe"]?.projectRelation).toBeNull();
    expect(snapshot.visible.provenance["fold:acme"]?.projectRelation).toBe("direct");
  });

  it("add_defaults, set and remove in a child never write a parent's edge into project_fold_sources", async () => {
    const { g1, europe, acme } = tree();
    await handleAddDefaults("main", acme.id, ["fold:spare"]);
    expect(edges(acme.id)).toEqual(["fold:acme", "fold:spare"]);
    await handleRemoveDefaults("main", acme.id, ["fold:europe"]);
    expect(edges(acme.id)).toEqual(["fold:acme", "fold:spare"]);
    await handleSetDefaults("main", acme.id, ["fold:acme"]);
    expect(edges(acme.id)).toEqual(["fold:acme"]);
    addProjectSources(acme.id, ["fold:acme"]);
    removeProjectSources(acme.id, ["fold:group"]);
    expect(edges(acme.id)).toEqual(["fold:acme"]);
    // The levels above are untouched.
    expect(edges(europe.id)).toEqual(["fold:europe"]);
    expect(edges(g1.id)).toEqual(["fold:group"]);
  });

  it("a bulk ensure on an inherited row never creates a child row, and a remove is refused", async () => {
    const { g1, acme } = tree();
    setProjectLink({ projectId: g1.id, entityType: "workspace", entityId: "group-contacts", access: "manage" });
    const service = await getContextConnectionsService();
    const ensured = await service.bulkUpdate(
      {
        project: acme.id,
        sourceIds: ["fold:group"],
        workspaceIds: [],
        membershipAction: "ensure",
      },
      { actor: "test" },
    );
    expect(ensured.results).toEqual([expect.objectContaining({ entityId: "fold:group", status: "unchanged" })]);
    expect(edges(acme.id)).toEqual(["fold:acme"]);

    await expect(
      service.bulkUpdate(
        { project: acme.id, sourceIds: ["fold:group"], membershipAction: "remove" },
        { actor: "test" },
      ),
    ).rejects.toMatchObject({
      code: "validation_failed",
      issues: [expect.objectContaining({ code: "project_knowledge_inherited_row", entityId: "fold:group" })],
    });
    expect(edges(g1.id)).toEqual(["fold:group"]);
    expect(listLinksForProject(acme.id, "workspace")).toEqual([]);
    expect(
      getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM project_fold_sources WHERE project_id = ?").get(acme.id),
    ).toEqual({ n: 1 });
  });
});
