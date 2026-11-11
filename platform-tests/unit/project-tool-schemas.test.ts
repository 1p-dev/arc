import { describe, expect, it } from "vitest";

import { AgentCreateInput, AgentForgeInput, JobCreateInput } from "../../runtime/src/agents/tools/registry/tool-schemas.js";
import { createContactListsManageTool } from "../../runtime/src/gateway/player-one-registrations/runtime/contactsAgentTools.js";
import { createTeamAdminTool } from "../../runtime/src/agents/tools/teams/team-admin.js";
import { createFlowBuildTool } from "../../runtime/src/gateway/player-one-registrations/runtime/flowBuildTool.js";
import { createMemorySystemCreateTool } from "../../runtime/src/knowledge/memory-system-create.js";
import { createWorkspaceCreateTool } from "../../runtime/src/workspaces/create-tool.js";

/**
 * Everything an agent creates lands in the calling chat's Project, and no
 * creation tool takes a parameter to place it elsewhere (#629).
 *
 * These tools used to share an optional `project_id` ("Defaults to the current
 * chat's project. Use project_list to choose another."). A job created through
 * it only half-worked: the workers were scoped to the job's Project, but the
 * coordinator is spawned as a child of the CALLING session and inherits the
 * CALLER's Project, so every coordinator-side read of the job's own Workspace
 * came back `workspace_in_another_project` and the coordinator closed the job
 * on its workers' word alone.
 *
 * Note what the removal does and does not do. These schemas do not set
 * `additionalProperties`, and the runtime's normaliser leaves the key absent for
 * a schema that already has `type` + `properties`
 * (`runtime/src/agents/pi-tools.schema.ts`), so JSON Schema's permissive
 * default applies: a model that still emits `project_id` gets **no error**. It
 * simply has no effect. This file guards the property's absence; the per-tool
 * suites guard that a stray one cannot move the created object.
 */

const CUT_SCHEMAS: Array<[string, { properties?: Record<string, unknown>; required?: readonly string[] }]> = [
  ["job_create", JobCreateInput],
  ["agent_create", AgentCreateInput],
  ["agent_forge", AgentForgeInput],
  ["workspace_create", createWorkspaceCreateTool().parameters],
  ["memory_system_create", createMemorySystemCreateTool().parameters],
  ["contact_lists_manage", createContactListsManageTool(undefined).parameters],
  // Born with none: a team is made in the chat's project, and added to more with project_membership.
  ["team_admin", createTeamAdminTool({ agentId: "main", sessionKey: "agent:main:chat" }).parameters],
];

describe("project-aware creation tool schemas", () => {
  it.each(CUT_SCHEMAS)("gives %s no cross-project selector", (_name, schema) => {
    expect(schema.properties).not.toHaveProperty("project_id");
    expect(JSON.stringify(schema)).not.toContain("project_list");
  });

  /**
   * The one deliberate exception, kept so a later sweep does not "finish" the
   * job by mistake. `flow_build`'s id is not placement: it is persisted as
   * `executionProjectId` on the `flow_builds` row and compared at dispatch
   * (`plugin/src/flowTriggerRuntime.ts`, which refuses when a trigger's Project
   * disagrees with its build's). Removing it would change what a built flow is
   * allowed to do, not merely where it was filed, so it was left alone on the
   * commit that cut the other six. Deleting it deserves its own reasoning.
   */
  it("leaves flow_build's execution Project alone", () => {
    const schema = createFlowBuildTool().parameters as { properties?: Record<string, unknown> };
    expect(schema.properties).toHaveProperty("project_id");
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
      "project_id",
    ]) {
      expect(schema.properties).not.toHaveProperty(retiredShapeField);
    }
  });
});
