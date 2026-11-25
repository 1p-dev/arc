import { describe, expect, it } from "vitest";
import { filterAppRows, type RowsLookup } from "./app-result-filters.js";
import { projectScopeOf } from "./method-project-scope.js";

/**
 * Adversarial review of PR #206 (v3, rows and declarations): what a project-scoped method still hands an app of
 * another project after its declared filter. Each case asserts the secure behaviour, so it fails while the hole is
 * open. Pure: the row filter is called directly with a payload in the handler's own shape, and the declarations are
 * read from the registry.
 */

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const PROJECT_B = "bbbbbbbb-0000-4000-8000-00000000000b";

// A team that spans two projects after `session_index.setProjects` moved its middle chat to A: the root and a
// grandchild stay in B.
const B_ROOT = "agent:main:dashboard:b-root";
const A_CHILD = "agent:main:subagent:a-child";
const B_GRANDCHILD = "agent:main:subagent:b-grandchild";
const filed: Record<string, string> = { [B_ROOT]: PROJECT_B, [A_CHILD]: PROJECT_A, [B_GRANDCHILD]: PROJECT_B };
const lookup: RowsLookup = { projectOfSession: (key) => filed[key] ?? "default" };

/** A `session_team.tree` answer as `readSessionTeamTree` builds it (`buildTeamRow`: `SessionGroupMember` plus lineage). */
function teamTreePayload() {
  const row = (key: string, extra: Record<string, unknown>) => ({
    key,
    agentId: "main",
    role: "child",
    depth: 1,
    childKeys: [],
    rootKey: B_ROOT,
    lastActiveAt: null,
    messageCount: 3,
    ...extra,
  });
  return {
    tree: {
      rootKey: B_ROOT,
      truncated: false,
      rows: [
        row(B_ROOT, { role: "root", depth: 0, childKeys: [A_CHILD], displayName: "B root" }),
        row(A_CHILD, {
          parentKey: B_ROOT,
          parentRelation: "spawnedBy",
          childKeys: [B_GRANDCHILD],
          displayName: "A child",
          // A manager's stop names the stopper by key (`session-branch-halt.ts`, `haltedBy: stopperKey`).
          haltedAt: 1_700_000_000_000,
          haltedBy: B_ROOT,
          harnessSubagent: { harness: "claude", parentSessionKey: B_ROOT },
        }),
        row(B_GRANDCHILD, { parentKey: A_CHILD, depth: 2, displayName: "B grandchild" }),
      ],
    },
  };
}

describe("review 206 v3: row filters keep no key of another project", () => {
  it("session_team.tree: a kept row's childKeys, rootKey, haltedBy and harness parent name no chat of B", () => {
    const answer = filterAppRows("teamTree", teamTreePayload(), PROJECT_A, lookup) as {
      tree: { rows: Array<Record<string, unknown>> };
    };
    // The row filter keeps A's row, as it should.
    expect(answer.tree.rows.map((row) => row.key)).toEqual([A_CHILD]);
    // But every key of B must be gone from the answer, the row's own fields included.
    const wire = JSON.stringify(answer);
    expect(wire).not.toContain(B_ROOT);
    expect(wire).not.toContain(B_GRANDCHILD);
  });
});

describe("review 206 v3: declarations that hand an app more than its project", () => {
  // `project.members.list` (`server-methods/projects.ts`) answers `linkedEntityIds:
  // listLinkedProjectEntityIds(entityType)`: every entity of that type linked to ANY project (job ids, flow ids
  // `<workspaceId>::<name>`, teams, contact lists), whatever `projectId` the pin hands it.
  it("project.members.list is refused to an app, or declares a filter that cuts its instance-wide list", () => {
    const declared = projectScopeOf("project.members.list");
    const cut = declared?.scope === "instance" || (declared?.scope === "project" && declared.rows !== undefined);
    expect(cut).toBe(true);
  });
});
