import { describe, expect, it } from "vitest";
import {
  selectWorkspacesForList,
} from "../../easyclaw/src/workspaces/list-query.js";
import type { Workspace } from "../../easyclaw/src/orchestration/types.js";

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

  /**
   * `workspace.list` takes its parameters straight off the wire, so every field
   * here is really `unknown`. The rule this pins is that a parameter the caller
   * did not mean -- a stray type, an unknown `kind`, whitespace where an id was
   * expected -- is IGNORED rather than applied. The other direction is the one
   * that hurts: a filter built from junk silently answers "you have no
   * workspaces", which reads to the caller as data loss rather than as a bad
   * request.
   */
  describe("parameter coercion", () => {
    it("ignores a params value that is not an object", () => {
      for (const raw of [undefined, null, "agentId=alpha", 7, true]) {
        expect(selectWorkspacesForList(rows, raw), JSON.stringify(raw) ?? "undefined").toEqual({
          workspaces: rows,
        });
      }
    });

    it("ignores a blank agentId instead of filtering to nothing", () => {
      for (const agentId of ["", "   "]) {
        expect(selectWorkspacesForList(rows, { agentId })).toEqual({ workspaces: rows });
      }
      // The control: a real id, whitespace and all, does filter.
      expect(selectWorkspacesForList(rows, { agentId: "\talpha\n" })).toEqual({
        workspaces: [rows[0], rows[2]],
      });
    });

    it("ignores a kind outside the three the model knows", () => {
      for (const kind of ["Agent", "everything", "", 3, null]) {
        expect(
          selectWorkspacesForList(rows, { kind }),
          JSON.stringify(kind) ?? "undefined",
        ).toEqual({ workspaces: rows });
      }
      for (const kind of ["agent", "files", "workspace"] as const) {
        expect(selectWorkspacesForList(rows, { kind }).workspaces.length, kind).toBeLessThan(
          rows.length,
        );
      }
    });

    it("matches name and description exactly, not by prefix or case", () => {
      expect(selectWorkspacesForList(rows, { name: "note" })).toEqual({ workspaces: [] });
      expect(selectWorkspacesForList(rows, { name: "Notes" })).toEqual({ workspaces: [] });
      expect(selectWorkspacesForList(rows, { name: "notes" })).toEqual({ workspaces: [rows[1]] });
    });

    it("treats an empty description as a filter, because absent and empty are not the same", () => {
      // None of the rows carries an empty description, so this narrows to
      // nothing rather than falling through to the whole list.
      expect(selectWorkspacesForList(rows, { description: "" })).toEqual({ workspaces: [] });
    });

    it("ignores a limit that is not a finite number", () => {
      for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, "2", null, {}]) {
        expect(selectWorkspacesForList(rows, { limit }), String(limit)).toEqual({
          workspaces: rows,
        });
      }
    });

    it("floors a fractional limit and clamps a negative one to nothing", () => {
      expect(selectWorkspacesForList(rows, { limit: 2.9 })).toEqual({
        workspaces: [rows[0], rows[1]],
      });
      expect(selectWorkspacesForList(rows, { limit: 0 })).toEqual({ workspaces: [] });
      expect(selectWorkspacesForList(rows, { limit: -10 })).toEqual({ workspaces: [] });
    });

    it("clamps the page at a thousand rows however large the caller asks for", () => {
      const many = Array.from({ length: 1_001 }, (_unused, index) => workspace(`ws-${index}`));

      expect(selectWorkspacesForList(many, { limit: 5_000 }).workspaces).toHaveLength(1_000);
      expect(selectWorkspacesForList(many, { limit: 1_000 }).workspaces).toHaveLength(1_000);
      // Without a limit the caller still gets everything: the clamp bounds a
      // requested page, it is not a default page size.
      expect(selectWorkspacesForList(many, {}).workspaces).toHaveLength(1_001);
    });

    it("composes filters and leaves the caller's array untouched", () => {
      const input = [...rows];

      expect(selectWorkspacesForList(input, { agentId: "alpha", kind: "workspace" })).toEqual({
        workspaces: [rows[2]],
      });

      expect(input).toEqual(rows);
    });
  });
});
