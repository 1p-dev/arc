/**
 * Add existing's kinds (components/projects/add-existing*.ts): every item of a kind with the projects it is in,
 * read project by project with `project.members.list` (a few at a time, a failed project left out rather than
 * failing the list) and judged as the list pages judge the project on screen, and the Project page's own call to add
 * it, with the runtime's confirmations, every refusal, and a job's move asked first and undoable.
 */
import { describe, expect, it, vi } from "vitest";

import { ConfirmationNeeded, MEMBERSHIP_READS_AT_ONCE, type ExistingItem, type ReadContext } from "@/components/projects/add-existing";
import { agentsKind, jobsKind, memorySpacesKind, workspacesKind } from "@/components/projects/add-existing-kinds";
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

const context = (): ReadContext => ({ search: "", memberships: new Map() });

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
const item = (id: string, projectIds: string[]): ExistingItem => ({ id, name: id, projectIds });

describe("reading every item with its projects", () => {
  it("names an agent's projects, and the Default Project for one linked nowhere, without naming a project to read", async () => {
    const gateway = gatewayWith({ agent: { garden: ["scout"], studio: ["scout"] } });
    const read = await agentsKind([agent("scout", "Scout"), agent("atlas", "Atlas")]).read(gateway, PROJECTS, context());
    expect(read).toEqual({
      unread: [],
      items: [
        { id: "scout", name: "Scout", projectIds: ["garden", "studio"] },
        { id: "atlas", name: "Atlas", projectIds: [DEFAULT_PROJECT_ID] },
      ],
    });
    for (const [method, params] of gateway.request.mock.calls) {
      expect(method).toBe("project.members.list");
      expect(params).toHaveProperty("projectId");
    }
  });

  it("reads a few projects at a time, and leaves out only a project whose read fails", async () => {
    const projects = Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, name: `Project ${i}` })) as Project[];
    let inFlight = 0;
    let most = 0;
    const request = vi.fn(async (_method: string, params: Record<string, unknown>) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      if (params.projectId === "p3") return { ok: false, error: { message: "timed out" } };
      return { ok: true, payload: { entityIds: params.projectId === "p7" ? ["scout"] : [], linkedEntityIds: ["scout"] } };
    });
    const read = await agentsKind([agent("scout", "Scout")]).read({ request } as unknown as GatewayClient, projects, context());
    expect(most).toBeLessThanOrEqual(MEMBERSHIP_READS_AT_ONCE);
    expect(request).toHaveBeenCalledTimes(20);
    expect(read).toEqual({ unread: ["p3"], items: [{ id: "scout", name: "Scout", projectIds: ["p7"] }] });
  });

  it("puts an agent's own Memory Space where its agent is, not to be added alone, and a global one everywhere", async () => {
    // A project link names a Memory Space by its registry id, its memory_id, never its slug.
    const gateway = gatewayWith({ agent: { studio: ["scout"] }, memory: { garden: ["id-recipes"], studio: ["recipes"] } });
    const system = (slug: string, extra: Partial<MemorySystemRow>) =>
      ({ slug, memory_id: `id-${slug}`, title: slug.toUpperCase(), ...extra }) as MemorySystemRow;
    const read = await memorySpacesKind([
      system("recipes", { space_kind: "shared" }),
      system("scout-notes", { space_kind: "agent", owner_agent_id: "scout" }),
      system("brand", { space_kind: "shared", global_access: { enabled: true } as MemorySystemRow["global_access"] }),
    ]).read(gateway, PROJECTS, context());
    expect(read.items).toEqual([
      { id: "id-recipes", name: "RECIPES", projectIds: ["garden"] },
      { id: "id-scout-notes", name: "SCOUT-NOTES", projectIds: ["studio"], locked: "Follows its agent" },
      { id: "id-brand", name: "BRAND", projectIds: [DEFAULT_PROJECT_ID, "garden", "studio"] },
    ]);
  });

  it("does the same for Workspaces, and reads jobs with the search, their count and the project each is in", async () => {
    const gateway = gatewayWith({ agent: {}, workspace: { garden: ["shared-ws"] }, job: { studio: ["job-1"] } });
    const workspaces = [
      { id: "shared-ws", name: "Shared", kind: "workspace" },
      { id: "scout-ws", name: "Scout's", kind: "agent", agentId: "scout" },
    ] as NamedWorkspace[];
    expect((await workspacesKind(workspaces).read(gateway, PROJECTS, context())).items).toEqual([
      { id: "shared-ws", name: "Shared", projectIds: ["garden"] },
      { id: "scout-ws", name: "Scout's", projectIds: [DEFAULT_PROJECT_ID], locked: "Follows its agent" },
    ]);
    const listJobs = vi.fn(async () => ({ jobs: [{ id: "job-1", title: "Quarterly report" }, { id: "job-2", title: "" }] as JobSummary[], total: 1500 }));
    const read = await jobsKind(listJobs).read(gateway, PROJECTS, { ...context(), search: "report" });
    expect(listJobs).toHaveBeenCalledWith("report");
    expect(read).toEqual({
      unread: [],
      total: 1500,
      items: [
        { id: "job-1", name: "Quarterly report", projectIds: ["studio"] },
        { id: "job-2", name: "job-2", projectIds: [DEFAULT_PROJECT_ID] },
      ],
    });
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
    const asked = await agentsKind([]).add(gateway, "garden", [item("scout", [])]).catch((cause: unknown) => cause);
    expect(asked).toBeInstanceOf(ConfirmationNeeded);
    expect((asked as ConfirmationNeeded).question.messages).toEqual(["Scout is sandboxed."]);
    expect(await (asked as ConfirmationNeeded).confirm()).toEqual({ added: ["scout"], refused: [] });
    expect(sent).toEqual([
      { project: "garden", agentIds: ["scout"], membershipAction: "ensure" },
      { project: "garden", agentIds: ["scout"], membershipAction: "ensure", confirmSandboxTargets: true },
    ]);
  });

  it("lists every refusal in the runtime's words with what did go in, and adds a Memory Space for use", async () => {
    const gateway = gatewayWith({}, (_method, params) => {
      if (params.agentIds) {
        return {
          ok: true,
          payload: {
            ok: false,
            projectIds: ["garden"],
            results: [
              { entityType: "agent", entityId: "scout", status: "updated" },
              { entityType: "agent", entityId: "front-desk", status: "failed", message: "Front desk serves the public and cannot join a project." },
              { entityType: "agent", entityId: "lobby", status: "failed", message: "Lobby serves the public and cannot join a project." },
            ],
            summary: { total: 3, updated: 1, unchanged: 0, failed: 2 },
          },
        };
      }
      return { ok: true, payload: { ok: true, projectIds: [], results: [], summary: { total: 1, updated: 1, unchanged: 0, failed: 0 } } };
    });
    expect(await agentsKind([]).add(gateway, "garden", [item("scout", []), item("front-desk", []), item("lobby", [])])).toEqual({
      added: ["scout"],
      refused: ["Front desk serves the public and cannot join a project.", "Lobby serves the public and cannot join a project."],
    });
    await memorySpacesKind([]).add(gateway, "garden", [item("recipes", [])]);
    expect(gateway.request).toHaveBeenLastCalledWith("context_connections.bulk_update", {
      project: "garden",
      memoryIds: ["recipes"],
      membershipAction: "ensure",
      linkPolicy: "use",
    });
  });

  it("asks before a job leaves its project, naming it and the project, and undoes the move by linking it back", async () => {
    const gateway = gatewayWith({}, () => ({ ok: true, payload: { ok: true } }));
    const kind = jobsKind(async () => ({ jobs: [], total: 0 }));
    const names: Record<string, string> = { [DEFAULT_PROJECT_ID]: "Default Project", garden: "Garden", studio: "Studio" };
    const report = { id: "job-1", name: "Quarterly report", projectIds: ["studio"] };
    expect(kind.ask?.([report], (id) => names[id], "garden")).toEqual({
      title: "Move this job to Garden?",
      messages: ["Quarterly report leaves Studio."],
      confirmLabel: "Move job",
    });
    const outcome = await kind.add(gateway, "garden", [report]);
    expect(outcome).toMatchObject({ added: ["job-1"], refused: [] });
    expect(gateway.request).toHaveBeenLastCalledWith("project.link", { projectId: "garden", entityType: "job", entityId: "job-1" });
    await outcome.undo?.();
    expect(gateway.request).toHaveBeenLastCalledWith("project.link", { projectId: "studio", entityType: "job", entityId: "job-1" });
  });
});
