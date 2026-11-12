/**
 * Add existing's kinds (components/projects/add-existing.ts): every item of a kind with the projects it is in,
 * read project by project with `project.members.list` and judged as the list pages judge the project on screen,
 * and the Project page's own call to add it, with the runtime's confirmations and refusals.
 */
import { describe, expect, it, vi } from "vitest";

import { agentsKind, ConfirmationNeeded, jobsKind, memorySpacesKind, workspacesKind } from "@/components/projects/add-existing";
import type { GatewayClient } from "@/gateway/client";
import type { JobSummary, NamedWorkspace } from "@/gateway/jobsApi";
import type { AgentEntry } from "@/monitors/agents";
import type { MemorySystemRow } from "@/monitors/memory-systems";
import { DEFAULT_PROJECT_ID, type Project } from "@/monitors/projects";

const PROJECTS = [
  { id: DEFAULT_PROJECT_ID, name: "Default Project" },
  { id: "garden", name: "Garden" },
  { id: "studio", name: "Studio" },
] as Project[];

/** `project.members.list` per project and kind: the members, and everything linked anywhere. */
function gatewayWith(members: Record<string, Record<string, string[]>>, other?: (method: string, params: Record<string, unknown>) => unknown) {
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "project.members.list") {
      const byProject = members[String(params.entityType)] ?? {};
      return {
        ok: true,
        payload: {
          entityIds: byProject[String(params.projectId)] ?? [],
          linkedEntityIds: [...new Set(Object.values(byProject).flat())],
        },
      };
    }
    return (other?.(method, params) ?? { ok: true, payload: {} }) as never;
  });
  return { request } as unknown as GatewayClient & { request: typeof request };
}

const agent = (id: string, name: string) => ({ id, name, isDefault: false, sessions: { count: 0 } }) as AgentEntry;

describe("reading every item with its projects", () => {
  it("names an agent's projects, and the Default Project for one linked nowhere, without naming a project to read", async () => {
    const gateway = gatewayWith({ agent: { garden: ["scout"], studio: ["scout"] } });
    const items = await agentsKind([agent("scout", "Scout"), agent("atlas", "Atlas")]).read(gateway, PROJECTS);
    expect(items).toEqual([
      { id: "scout", name: "Scout", projectIds: ["garden", "studio"] },
      { id: "atlas", name: "Atlas", projectIds: [DEFAULT_PROJECT_ID] },
    ]);
    for (const [method, params] of gateway.request.mock.calls) {
      expect(method).toBe("project.members.list");
      expect(params).toHaveProperty("projectId");
    }
  });

  it("puts an agent's own Memory Space where its agent is, not to be added alone, and a global one everywhere", async () => {
    const gateway = gatewayWith({ agent: { studio: ["scout"] }, memory: { garden: ["recipes"] } });
    const system = (slug: string, extra: Partial<MemorySystemRow>) => ({ slug, title: slug.toUpperCase(), ...extra }) as MemorySystemRow;
    const items = await memorySpacesKind([
      system("recipes", { space_kind: "shared" }),
      system("scout-notes", { space_kind: "agent", owner_agent_id: "scout" }),
      system("brand", { space_kind: "shared", global_access: { enabled: true } as MemorySystemRow["global_access"] }),
    ]).read(gateway, PROJECTS);
    expect(items).toEqual([
      { id: "recipes", name: "RECIPES", projectIds: ["garden"] },
      { id: "scout-notes", name: "SCOUT-NOTES", projectIds: ["studio"], locked: "Follows its agent" },
      { id: "brand", name: "BRAND", projectIds: [DEFAULT_PROJECT_ID, "garden", "studio"] },
    ]);
  });

  it("does the same for Workspaces, and reads every job with the project it is in", async () => {
    const gateway = gatewayWith({ agent: {}, workspace: { garden: ["shared-ws"] }, job: { studio: ["job-1"] } });
    const workspaces = [
      { id: "shared-ws", name: "Shared", kind: "workspace" },
      { id: "scout-ws", name: "Scout's", kind: "agent", agentId: "scout" },
    ] as NamedWorkspace[];
    expect(await workspacesKind(workspaces).read(gateway, PROJECTS)).toEqual([
      { id: "shared-ws", name: "Shared", projectIds: ["garden"] },
      { id: "scout-ws", name: "Scout's", projectIds: [DEFAULT_PROJECT_ID], locked: "Follows its agent" },
    ]);
    const jobs = [{ id: "job-1", title: "Quarterly report" }, { id: "job-2", title: "" }] as JobSummary[];
    expect(await jobsKind(async () => jobs).read(gateway, PROJECTS)).toEqual([
      { id: "job-1", name: "Quarterly report", projectIds: ["studio"] },
      { id: "job-2", name: "job-2", projectIds: [DEFAULT_PROJECT_ID] },
    ]);
  });
});

describe("adding with the Project page's call", () => {
  it("asks the runtime's sandbox confirmation, and confirms with the same request", async () => {
    const sent: Record<string, unknown>[] = [];
    const gateway = gatewayWith({}, (method, params) => {
      if (method !== "context_connections.bulk_update") return undefined;
      sent.push(params);
      return params.confirmSandboxTargets
        ? { ok: true, payload: { ok: true, projectIds: ["garden"], results: [], summary: { total: 1, updated: 1, unchanged: 0, failed: 0 } } }
        : { ok: false, payload: { message: "Confirm", issues: [{ code: "sandbox_target_confirmation_required", message: "Scout is sandboxed." }] } };
    });
    const asked = await agentsKind([]).add(gateway, "garden", ["scout"]).catch((cause: unknown) => cause);
    expect(asked).toBeInstanceOf(ConfirmationNeeded);
    expect((asked as ConfirmationNeeded).messages).toEqual(["Scout is sandboxed."]);
    expect(await (asked as ConfirmationNeeded).confirm()).toEqual({ refused: null });
    expect(sent).toEqual([
      { project: "garden", agentIds: ["scout"], membershipAction: "ensure" },
      { project: "garden", agentIds: ["scout"], membershipAction: "ensure", confirmSandboxTargets: true },
    ]);
  });

  it("gives a refusal in the runtime's own sentence, and adds a Memory Space for use", async () => {
    const gateway = gatewayWith({}, (method, params) => {
      if (params.agentIds) {
        return { ok: false, payload: { message: "Invalid request", issues: [{ code: "agent_public", message: "Front desk serves the public and cannot join a project." }] } };
      }
      return { ok: true, payload: { ok: true, projectIds: [], results: [], summary: { total: 1, updated: 1, unchanged: 0, failed: 0 } } };
    });
    expect(await agentsKind([]).add(gateway, "garden", ["front-desk"])).toEqual({ refused: "Front desk serves the public and cannot join a project." });
    await memorySpacesKind([]).add(gateway, "garden", ["recipes"]);
    expect(gateway.request).toHaveBeenLastCalledWith("context_connections.bulk_update", {
      project: "garden",
      memoryIds: ["recipes"],
      membershipAction: "ensure",
      linkPolicy: "use",
    });
  });
});
