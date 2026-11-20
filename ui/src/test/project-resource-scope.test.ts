import { describe, expect, it } from "vitest";

import { memorySystemMatchesProject } from "@/lib/memory-scope";
import { projectResourceMatchesProject } from "@/lib/project-resource-scope";

// A Workspace link names it by its id; a memory link names a space by its registry id, its memory_id.
const resourceMembership = {
  shared: ["project-a"],
  "id-shared": ["project-a"],
};
const agentMembership = {
  writer: ["project-b"],
};

describe("derived project resource scope", () => {
  it("follows a primary Memory's owner instead of requiring a Memory link", () => {
    const primary = {
      slug: "writer-memory",
      space_kind: "agent",
      owner_agent_id: "writer",
    } as never;

    expect(memorySystemMatchesProject(
      primary,
      resourceMembership,
      agentMembership,
      "project-b",
    )).toBe(true);
    expect(memorySystemMatchesProject(
      primary,
      resourceMembership,
      agentMembership,
      "project-a",
    )).toBe(false);
  });

  it("keeps shared Memories on project or explicit Global policy", () => {
    const shared = {
      slug: "shared",
      memory_id: "id-shared",
      space_kind: "shared",
      owner_agent_id: null,
    };
    expect(memorySystemMatchesProject(
      shared as never,
      resourceMembership,
      agentMembership,
      "project-a",
    )).toBe(true);
    expect(memorySystemMatchesProject(
      { ...shared, global_access: { enabled: true, linkPolicy: "use" } } as never,
      resourceMembership,
      agentMembership,
      "project-b",
    )).toBe(true);
  });

  it("follows an agent Workspace's owner and keeps shared Workspaces explicit", () => {
    expect(projectResourceMatchesProject({
      resourceId: "writer-workspace",
      resourceMembership,
      ownerAgentId: "writer",
      agentMembership,
      projectId: "project-b",
    })).toBe(true);
    expect(projectResourceMatchesProject({
      resourceId: "writer-workspace",
      resourceMembership,
      ownerAgentId: "writer",
      agentMembership,
      projectId: "project-a",
    })).toBe(false);
    expect(projectResourceMatchesProject({
      resourceId: "shared",
      resourceMembership,
      agentMembership,
      projectId: "project-a",
    })).toBe(true);
  });

  it("shows an explicitly Global shared Workspace in every project", () => {
    expect(projectResourceMatchesProject({
      resourceId: "global-workspace",
      resourceMembership,
      agentMembership,
      projectId: "project-b",
      global: true,
    })).toBe(true);
  });
});
