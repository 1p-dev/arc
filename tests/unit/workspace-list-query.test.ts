import { describe, expect, it } from "vitest";
import {
  selectWorkspacesForList,
} from "../../plugin/src/rpc/workspace-list-query.js";
import type { Workspace } from "openclaw/plugin-sdk/easy-orchestration";

function workspace(
  id: string,
  values: Partial<Workspace> = {},
): Workspace {
  return {
    id,
    slug: id,
    name: id,
    localPath: `/tmp/${id}`,
    isDefault: false,
    isManual: true,
    isPinned: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...values,
  };
}

describe("workspace.list query", () => {
  const rows = [
    workspace("first", { agentId: "alpha", kind: "agent" }),
    workspace("notes", {
      description: "__personal_notes__",
      kind: "workspace",
    }),
    workspace("second", { agentId: "alpha", kind: "workspace" }),
  ];

  it("preserves the full list when no filters are supplied", () => {
    expect(selectWorkspacesForList(rows, undefined)).toEqual({
      workspaces: rows,
    });
  });

  it("filters and limits rows", () => {
    expect(
      selectWorkspacesForList(rows, {
        agentId: " alpha ",
        kind: "agent",
        limit: 1,
      }),
    ).toEqual({
      workspaces: [rows[0]],
    });
    expect(
      selectWorkspacesForList(rows, {
        description: "__personal_notes__",
        limit: 1,
      }),
    ).toEqual({
      workspaces: [rows[1]],
    });
    expect(
      selectWorkspacesForList(rows, {
        name: "notes",
        kind: "workspace",
        limit: 1,
      }),
    ).toEqual({
      workspaces: [rows[1]],
    });
  });
});
