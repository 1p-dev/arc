import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  assertProjectParentAllowed,
  listProjectAncestors,
  listProjectChildren,
  listProjectDescendantIds,
  orderParentsFirst,
  validateProjectForest,
  withProjectDescendants,
} from "./ancestry.js";
import { createProject, getProject, setProjectParent, updateProject } from "./store.js";
import { DEFAULT_PROJECT_ID } from "./types.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-ancestry-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

/** Northwind Holding > Europe > Acme Ltd, plus a loose Beta GmbH. */
function holding() {
  const g1 = createProject({ name: "Northwind Holding" });
  const europe = createProject({ name: "Europe", parentId: g1.id });
  const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
  const beta = createProject({ name: "Beta GmbH" });
  return { g1, europe, acme, beta };
}

/** The sentence a project refusal carries; fails when nothing was refused. */
function refusalSentence(work: () => unknown): string | undefined {
  try {
    work();
  } catch (error) {
    return (error as { sentence?: string }).sentence;
  }
  throw new Error("expected a refusal");
}

const ID_A = "aaaaaaaa-0000-4000-8000-000000000001";
const ID_B = "aaaaaaaa-0000-4000-8000-000000000002";
const ID_C = "aaaaaaaa-0000-4000-8000-000000000003";
const ID_D = "aaaaaaaa-0000-4000-8000-000000000004";

describe("project ancestry", () => {
  it("a project has at most one parent and a move takes its subtree", () => {
    const { g1, europe, acme, beta } = holding();
    expect(getProject(europe.id)?.parentId).toBe(g1.id);
    expect(listProjectAncestors(acme.id)).toEqual([
      { id: europe.id, name: "Europe", depth: 1 },
      { id: g1.id, name: "Northwind Holding", depth: 2 },
    ]);
    expect(listProjectChildren(g1.id)).toEqual([{ id: europe.id, name: "Europe" }]);

    // One pointer: a new parent replaces the old one, and Acme comes along.
    setProjectParent(europe.id, beta.id);
    expect(listProjectChildren(g1.id)).toEqual([]);
    expect(listProjectChildren(beta.id)).toEqual([{ id: europe.id, name: "Europe" }]);
    expect(listProjectAncestors(acme.id).map((ancestor) => ancestor.id)).toEqual([europe.id, beta.id]);
    expect(listProjectDescendantIds(beta.id)).toEqual([europe.id, acme.id]);
  });

  it("refuses self-parenting and a parent inside the moved subtree", () => {
    const { g1, europe, acme } = holding();
    expect(() => setProjectParent(g1.id, g1.id)).toThrow("project_parent_cycle");
    expect(() => setProjectParent(g1.id, europe.id)).toThrow("project_parent_cycle");
    expect(() => setProjectParent(g1.id, acme.id)).toThrow("project_parent_cycle");
    expect(getProject(g1.id)?.parentId).toBeNull();
  });

  it("refuses a move deeper than three: new parent depth + 1 + subtree height", () => {
    const { g1, europe, acme, beta } = holding();
    // Acme sits at level 3, so nothing can go under it.
    expect(() => createProject({ name: "Too Deep", parentId: acme.id })).toThrow("project_parent_too_deep");
    // Europe has a subtree of height 1; under Beta (level 1) it fits exactly.
    expect(setProjectParent(europe.id, beta.id).parentId).toBe(beta.id);
    // Beta now has a subtree of height 2, so under G1 (level 1) it would reach level 4.
    expect(() => setProjectParent(beta.id, g1.id)).toThrow("project_parent_too_deep");
    // And the refusal says by how much.
    try {
      setProjectParent(beta.id, g1.id);
    } catch (error) {
      expect((error as { sentence?: string }).sentence).toBe(
        "Projects go at most 3 levels deep. Northwind Holding is at level 1, so Beta GmbH and its sub-projects would reach level 4.",
      );
    }
  });

  it("the depth refusal names a project being created, and reads right before it has a name", () => {
    const { acme } = holding();
    // The live run read "so A new project would reach level 4.": a stand-in
    // capitalized for the start of a sentence, used in the middle of one.
    expect(refusalSentence(() => createProject({ name: "Too Deep", parentId: acme.id }))).toBe(
      "Projects go at most 3 levels deep. Acme Ltd is at level 3, so Too Deep would reach level 4.",
    );
    expect(
      refusalSentence(() => assertProjectParentAllowed(getPlayerOneDb(), { projectId: null, parentId: acme.id })),
    ).toBe("Projects go at most 3 levels deep. Acme Ltd is at level 3, so a new project would reach level 4.");
  });

  it("the cycle refusals name both projects", () => {
    const { g1, europe } = holding();
    expect(refusalSentence(() => setProjectParent(g1.id, g1.id))).toBe("Northwind Holding can't be its own parent.");
    expect(refusalSentence(() => setProjectParent(g1.id, europe.id))).toBe(
      "Europe is one of Northwind Holding's sub-projects, so it can't be its parent.",
    );
  });

  it("a knowledge event for a project also names every project below it, each once", () => {
    const { g1, europe, acme, beta } = holding();
    expect(withProjectDescendants([g1.id, europe.id, beta.id])).toEqual([g1.id, europe.id, acme.id, beta.id]);
    expect(withProjectDescendants([acme.id])).toEqual([acme.id]);
  });

  it("Default Project can neither have nor be a parent", () => {
    const { g1 } = holding();
    expect(() => setProjectParent(DEFAULT_PROJECT_ID, g1.id)).toThrow("project_parent_default_project");
    expect(() => setProjectParent(g1.id, DEFAULT_PROJECT_ID)).toThrow("project_parent_default_project");
    expect(() => createProject({ name: "Under Default", parentId: DEFAULT_PROJECT_ID })).toThrow(
      "project_parent_default_project",
    );
    expect(() => updateProject(DEFAULT_PROJECT_ID, { parentId: g1.id })).toThrow("project_parent_default_project");
  });

  it("a corrupted cyclic chain written straight to the table still terminates", () => {
    const { g1, europe, acme } = holding();
    // A loop no code path can write: G1 under Acme, under Europe, under G1.
    getPlayerOneDb().prepare("UPDATE projects SET parent_id = ? WHERE id = ?").run(acme.id, g1.id);
    const ancestors = listProjectAncestors(acme.id);
    expect(ancestors.map((ancestor) => ancestor.id)).toEqual([europe.id, g1.id]);
    expect(listProjectDescendantIds(g1.id).toSorted()).toEqual([europe.id, acme.id].toSorted());
    // A move into the loop is refused rather than walked forever.
    const loose = createProject({ name: "Loose" });
    expect(() => setProjectParent(loose.id, europe.id)).toThrow(/project_parent_(cycle|too_deep)/);
  });

  it("validateProjectForest refuses unknown parents, cycles, Default and depth four", () => {
    const flat = [
      { id: DEFAULT_PROJECT_ID, parentId: null },
      { id: ID_A, parentId: null },
      { id: ID_B, parentId: ID_A },
      { id: ID_C, parentId: ID_B },
    ];
    expect(() => validateProjectForest(flat)).not.toThrow();
    expect(() =>
      validateProjectForest([...flat, { id: ID_D, parentId: "bbbbbbbb-0000-4000-8000-000000000009" }]),
    ).toThrow("project_parent_invalid");
    expect(() =>
      validateProjectForest([
        { id: ID_A, parentId: ID_C },
        { id: ID_B, parentId: ID_A },
        { id: ID_C, parentId: ID_B },
      ]),
    ).toThrow("project_parent_cycle");
    expect(() => validateProjectForest([{ id: ID_A, parentId: ID_A }])).toThrow("project_parent_cycle");
    expect(() => validateProjectForest([...flat, { id: ID_D, parentId: DEFAULT_PROJECT_ID }])).toThrow(
      "project_parent_default_project",
    );
    expect(() =>
      validateProjectForest([
        { id: DEFAULT_PROJECT_ID, parentId: ID_A },
        { id: ID_A, parentId: null },
      ]),
    ).toThrow("project_parent_default_project");
    expect(() => validateProjectForest([...flat, { id: ID_D, parentId: ID_C }])).toThrow("project_parent_too_deep");
  });

  it("orderParentsFirst puts every parent before its children", () => {
    const entries = [
      { id: ID_C, parentId: ID_B },
      { id: ID_D, parentId: null },
      { id: ID_B, parentId: ID_A },
      { id: ID_A, parentId: null },
    ];
    const ordered = orderParentsFirst(entries).map((entry) => entry.id);
    expect(ordered.toSorted()).toEqual([ID_A, ID_B, ID_C, ID_D].toSorted());
    expect(ordered.indexOf(ID_A)).toBeLessThan(ordered.indexOf(ID_B));
    expect(ordered.indexOf(ID_B)).toBeLessThan(ordered.indexOf(ID_C));
    // A cycle comes out once each, without looping.
    const cyclic = orderParentsFirst([
      { id: ID_A, parentId: ID_B },
      { id: ID_B, parentId: ID_A },
    ]);
    expect(cyclic.map((entry) => entry.id).toSorted()).toEqual([ID_A, ID_B]);
  });
});
