import { describe, expect, it } from "vitest";

import type { FoldRuntimeItem } from "@/gateway/foldApi";
import { groupFoldRuntimeItems } from "@/pages/fold/fold-groups";

function runtime(
  runtimeId: string,
  projects: Array<{ id: string; name: string }>,
): FoldRuntimeItem {
  return {
    runtime_id: runtimeId,
    project_id: runtimeId,
    name: runtimeId,
    associations: {
      projects,
      memory_spaces: [],
      workspaces: [],
      sources: [],
    },
  };
}

describe("Fold runtime grouping", () => {
  it("renders each runtime once under owned, shared or unassigned groups", () => {
    const groups = groupFoldRuntimeItems([
      runtime("owned", [{ id: "project-1", name: "Project One" }]),
      runtime("shared", [
        { id: "project-1", name: "Project One" },
        { id: "project-2", name: "Project Two" },
      ]),
      runtime("unassigned", []),
    ]);

    expect(groups.map((group) => group.name)).toEqual([
      "Shared across projects",
      "Project One",
      "Unassigned",
    ]);
    expect(groups.flatMap((group) => group.items).map((item) => item.runtime_id).sort()).toEqual([
      "owned",
      "shared",
      "unassigned",
    ]);
  });
});
