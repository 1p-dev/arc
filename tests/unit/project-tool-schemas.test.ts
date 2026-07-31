import { describe, expect, it } from "vitest";

import { AgentCreateInput, AgentForgeInput, JobCreateInput } from "../../plugin/src/tool-schemas.js";
import { createMemorySystemCreateTool } from "../../plugin/src/tools/memory-system-create.js";
import { createWorkspaceCreateTool } from "../../plugin/src/tools/workspace-create.js";

function expectProjectSelector(schema: { properties?: Record<string, unknown> }): void {
  expect(schema.properties).toHaveProperty("project_id");
  expect(schema.properties?.project_id).toMatchObject({ type: "string" });
  const description = JSON.stringify(schema.properties?.project_id);
  expect(description).toMatch(/current chat(?:'s)? project/);
  expect(description).toContain("project_list");
}

describe("project-aware creation tool schemas", () => {
  it("exposes the same optional project selector on jobs, agents, forge, workspaces, and memories", () => {
    expectProjectSelector(JobCreateInput);
    expectProjectSelector(AgentCreateInput);
    expectProjectSelector(AgentForgeInput);
    expectProjectSelector(createWorkspaceCreateTool().parameters);
    expectProjectSelector(createMemorySystemCreateTool().parameters);
  });

  it("does not accidentally make project_id required", () => {
    for (const schema of [
      JobCreateInput,
      AgentCreateInput,
      AgentForgeInput,
      createWorkspaceCreateTool().parameters,
      createMemorySystemCreateTool().parameters,
    ]) {
      expect(schema.required ?? []).not.toContain("project_id");
    }
  });

  it("keeps job descriptions outcome-first and coordinator-owned", () => {
    const description = JobCreateInput.properties.description.description;
    expect(description).toContain("what must be achieved, not how to orchestrate it");
    expect(description).toContain("execution constraints explicitly requested by the operator");
    expect(description).toContain("Leave task breakdown, agent selection, sequencing, tools, synthesis and verification approach to the coordinator");
    expect(description).toContain("a specialist workflow contract");
  });

  it("keeps new Memory Space creation neutral", () => {
    const schema = createMemorySystemCreateTool().parameters;
    expect(schema.required).toEqual(["slug", "title", "audience", "readme"]);
    expect(schema.properties).toHaveProperty("summary");
    for (const retiredShapeField of [
      "read",
      "write",
      "categories",
      "extra_folders",
      "style_skill",
      "include_suggestions",
    ]) {
      expect(schema.properties).not.toHaveProperty(retiredShapeField);
    }
  });
});
