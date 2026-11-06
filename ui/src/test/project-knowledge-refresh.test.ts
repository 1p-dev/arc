/**
 * Which changes reach an open Knowledge page (private-repo/1p/plans/projects/sections/07-project-parents.md,
 * U2). Knowledge passes down the tree, so a page hears a change to its project,
 * to any project above it and to any project below it, and nothing beside it.
 * The tree is the plan's worked example: Northwind Holding › Europe › Acme Ltd, with
 * Beta GmbH beside Europe, and Northwind a separate top-level project.
 */

import { describe, expect, it } from "vitest";

import {
  knowledgeEventConcernsProject,
  type KnowledgeChangeEvent,
} from "@/lib/project-knowledge-refresh";

const TREE = [
  { id: "g1", name: "Northwind Holding", parentId: null },
  { id: "europe", name: "Europe", parentId: "g1" },
  { id: "beta", name: "Beta GmbH", parentId: "g1" },
  { id: "acme", name: "Acme Ltd", parentId: "europe" },
  { id: "northwind", name: "Northwind", parentId: null },
];

function projectChange(payload: Record<string, unknown>): KnowledgeChangeEvent {
  return { type: "projects.updated", payload };
}

function connectionsChange(projectIds: string[]): KnowledgeChangeEvent {
  return {
    type: "context_connections.updated",
    entityId: "all",
    payload: { action: "inheritance_update", projectIds },
  };
}

function reaches(event: KnowledgeChangeEvent, projectId: string): boolean {
  return knowledgeEventConcernsProject(event, projectId, TREE);
}

describe("which changes reach an open Knowledge page", () => {
  it("a Knowledge page refreshes when a change names its project or a project above it", () => {
    const naming = (projectId: string) =>
      projectChange({ action: "default_workspace_set", projectId });

    expect(reaches(naming("europe"), "europe")).toBe(true);
    expect(reaches(naming("g1"), "europe")).toBe(true);
    // Knowledge never flows up, so a project below changing its own does not reach the page.
    expect(reaches(naming("acme"), "europe")).toBe(false);
    expect(reaches(naming("beta"), "europe")).toBe(false);
    expect(reaches(naming("northwind"), "europe")).toBe(false);

    expect(reaches(connectionsChange(["acme"]), "g1")).toBe(false);
    expect(reaches(connectionsChange(["g1", "europe", "beta", "acme"]), "acme")).toBe(true);
    expect(reaches(connectionsChange(["beta"]), "acme")).toBe(false);
    // An orchestration envelope names its project in entityId.
    expect(reaches({ type: "projects.updated", entityId: "g1" }, "acme")).toBe(true);
  });

  it("a grandparent's links, pass-on settings, default Workspace and parent reach every project below it", () => {
    const changes = [
      projectChange({ action: "link", entityType: "memory", entityId: "board-minutes", projectIds: ["g1"] }),
      projectChange({ action: "link_access_set", projectId: "g1", entityType: "memory", entityId: "board-minutes" }),
      projectChange({ action: "unlink", projectId: "g1", entityType: "workspace", entityId: "group-files" }),
      projectChange({ action: "default_workspace_set", projectId: "g1" }),
      projectChange({ action: "update", projectId: "g1" }),
      projectChange({ action: "parent_set", projectId: "g1", parentId: "northwind", previousParentId: null }),
      // The runtime names the project and its descendants on a knowledge change.
      connectionsChange(["g1", "europe", "beta", "acme"]),
    ];
    for (const change of changes) {
      expect(reaches(change, "acme")).toBe(true);
      expect(reaches(change, "europe")).toBe(true);
    }
  });

  it("a child created, moved or deleted reaches its parents and leaves its siblings alone", () => {
    const created = projectChange({ action: "create", projectId: "new-child", parentId: "europe" });
    expect(reaches(created, "europe")).toBe(true);
    expect(reaches(created, "g1")).toBe(true);
    expect(reaches(created, "beta")).toBe(false);

    const moved = projectChange({ action: "parent_set", projectId: "acme", parentId: "beta", previousParentId: "europe" });
    expect(reaches(moved, "europe")).toBe(true);
    expect(reaches(moved, "beta")).toBe(true);
    expect(reaches(moved, "g1")).toBe(true);
    expect(reaches(moved, "northwind")).toBe(false);

    // The tree is the one held before the list refetches, so a deleted
    // project still sits under its parent.
    const deleted = projectChange({ action: "delete", projectId: "acme" });
    expect(reaches(deleted, "europe")).toBe(true);
    expect(reaches(deleted, "g1")).toBe(true);
    expect(reaches(deleted, "beta")).toBe(false);
  });

  it("chats, pins and browser profiles filed in another project of the line do not refresh a page", () => {
    for (const action of ["session_set", "session_delete", "pin_set", "browser_profile_link", "browser_profile_unlink"]) {
      expect(reaches(projectChange({ action, projectId: "g1" }), "acme")).toBe(false);
      expect(reaches(projectChange({ action, projectId: "acme" }), "g1")).toBe(false);
      // The page's own project still refreshes, as before.
      expect(reaches(projectChange({ action, projectId: "acme" }), "acme")).toBe(true);
    }
  });

  it("a change that names no project reaches every page, and a set counts as naming none", () => {
    expect(reaches(projectChange({ action: "reconcile", entityType: "agent" }), "northwind")).toBe(true);
    expect(reaches(projectChange({ action: "global_link_set", entityType: "memory", entityId: "handbook" }), "acme")).toBe(true);
    expect(reaches(connectionsChange([]), "acme")).toBe(true);
    // A set lists the projects an item now has, not those that lost it.
    expect(
      reaches(
        projectChange({ action: "set", entityType: "memory", entityId: "handbook", projectIds: ["beta"] }),
        "acme",
      ),
    ).toBe(true);
  });

  it("changes to what every project can see reach every page, and other events none", () => {
    for (const type of [
      "memory_systems.updated",
      "agents.updated",
      "workspace.updated",
      "workspace.deleted",
      "skills.updated",
    ]) {
      expect(reaches({ type, entityId: "all" }, "acme")).toBe(true);
    }
    expect(reaches({ type: "jobs.updated", entityId: "all" }, "acme")).toBe(false);
  });

  it("without the tree, only changes naming the project itself reach it", () => {
    const change = projectChange({ action: "default_workspace_set", projectId: "g1" });
    expect(knowledgeEventConcernsProject(change, "acme", [])).toBe(false);
    expect(knowledgeEventConcernsProject(change, "g1", [])).toBe(true);
  });
});
