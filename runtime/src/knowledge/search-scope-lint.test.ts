import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs guard script, no declarations; this is its self-test.
import { findViolations } from "../../scripts/check-search-scope-centralised.mjs";

/**
 * Self-test for the search-scope centralisation guard.
 *
 * A lint's failure mode is failing to fail, and this one guards a SECURITY
 * boundary: issue #688, where `context_search` built its automatic source set
 * from project membership and every agent searched every other agent's private
 * engram. The resolver now owns that decision; the guard exists so a second
 * answer cannot grow beside it unnoticed.
 *
 * It is only worth its place in `pnpm check` if it still catches the three
 * shapes the #688 census found, and only tolerable there if it does not cry
 * wolf on the ordinary population of a binding, a type declaration, or a local
 * variable that merely shares a name.
 */

const at = (source: string) => findViolations(source, "probe.ts").map((v: { kind: string }) => v.kind);

describe("what the guard must catch", () => {
  it("catches the #688 shape: filtering bindings on their access facts", () => {
    expect(at("const ids = bindings.filter((binding) => binding.searchAccess).map((b) => b.sourceId);")).toEqual([
      "binding access fact read",
    ]);
    expect(at("const ok = snapshot.memories.some((binding) => binding.readAccess);")).toEqual([
      "binding access fact read",
    ]);
  });

  it("catches a source list derived from project membership, direct or effective (project parents split the reader)", () => {
    expect(at("const ids = scope.projectSources.map((binding) => binding.sourceId);")).toEqual([
      "project-membership source list",
    ]);
    expect(at("const ids = [...projectScope.directFoldSourceIds];")).toEqual(["project-membership source list"]);
    expect(at("const bindings = scope.projectSourceBindings.filter(Boolean);")).toEqual([
      "project-membership source list",
    ]);
    expect(at("const bindings = getProjectEffectiveSourceBindings(projectId);")).toEqual([
      "project-membership source list",
    ]);
    expect(at("const ids = getProjectDirectSourceIds(projectId);")).toEqual(["project-membership source list"]);
    expect(at("const links = getProjectSources(projectId);")).toEqual(["project-membership source list"]);
    expect(at("const ids = await ports.getProjectDirectSourceIds(projectId);")).toEqual([
      "project-membership source list",
    ]);
  });

  it("catches a direct read of the membership rows", () => {
    expect(
      at('const rows = db.prepare("SELECT source_id FROM project_fold_sources WHERE project_id = ?").all(id);'),
    ).toEqual(["project_fold_sources row read"]);
    expect(
      at("const rows = db.prepare(`SELECT source_id FROM project_fold_sources WHERE project_id = ${id}`);"),
    ).toEqual(["project_fold_sources row read"]);
  });

  it("reports one site per line, not one per node in the chain", () => {
    // `scope.projectSources` and the `.map` around it are one thing to fix.
    expect(at("const ids = scope.projectSources.map((b) => b.sourceId).filter(Boolean);")).toHaveLength(1);
  });
});

describe("what the guard must NOT catch (the cry-wolf controls)", () => {
  it("ignores POPULATING a binding, which is how the facts get there", () => {
    expect(at("const binding = { sourceId, searchAccess: access.search, readAccess: access.read };")).toEqual([]);
  });

  it("ignores type declarations", () => {
    expect(at("type Binding = { searchAccess: boolean; readAccess: boolean };")).toEqual([]);
    expect(
      at(
        "type Scope = { projectSources: readonly Binding[]; directFoldSourceIds: string[]; projectSourceBindings: B[] };",
      ),
    ).toEqual([]);
    expect(at("interface Port { getProjectDirectSourceIds(projectId: string): Promise<string[]>; }")).toEqual([]);
  });

  it("ignores a local that merely shares the name", () => {
    expect(at("const projectSources = new Map();\nprojectSources.set(key, value);")).toEqual([]);
    expect(at("const projectSources = new Map();\nconst previous = projectSources.get(key);")).toEqual([]);
  });

  it("ignores a method DEFINITION of the accessor", () => {
    expect(at("const port = {\n  async getProjectDirectSourceIds(projectId) {\n    return [];\n  },\n};")).toEqual([]);
  });

  it("ignores unrelated SQL and unrelated property names", () => {
    expect(at('const rows = db.prepare("SELECT id FROM fold_sources").all();')).toEqual([]);
    expect(at("const ok = binding.writeAccess;")).toEqual([]);
    expect(at("const ids = scope.workspaceConnections;")).toEqual([]);
  });
});

describe("the allowance", () => {
  it("honours a marker with a reason, on the line and in the block above", () => {
    expect(at("const ids = getProjectDirectSourceIds(projectId); // search-scope-allow: management read-back")).toEqual(
      [],
    );
    expect(
      at(
        [
          "// search-scope-allow: the backup export copies these rows into an",
          "// archive; nothing reads them back as a search set.",
          "const ids = getProjectDirectSourceIds(projectId);",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("refuses a bare marker with no reason", () => {
    expect(at("const ids = getProjectDirectSourceIds(projectId); // search-scope-allow:")).toEqual([
      "project-membership source list",
    ]);
  });

  it("does not let a marker leak past intervening code", () => {
    expect(
      at(
        [
          "// search-scope-allow: this reason belongs to the line below it",
          "const first = getProjectSources(projectId);",
          "const second = getProjectDirectSourceIds(projectId);",
        ].join("\n"),
      ),
    ).toEqual(["project-membership source list"]);
  });
});
