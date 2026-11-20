import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contextConnectionsHandlers } from "../gateway/server-methods/context-connections.js";
import { subscribeDomainEvents } from "../infra/domain-events/bus.js";
import type { DomainEvent } from "../infra/domain-events/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { exportKnowledgeSettings } from "../projects/knowledge-settings.js";
import {
  createProject,
  listLinksForProject,
  setGlobalLink,
  setProjectDefaultWorkspace,
  setProjectLink,
  setSystemAgentIds,
} from "../projects/store.js";
import { clearContextConnectionsServiceForTests, getContextConnectionsService } from "./default-service.js";
import { createContextConnectionsTool } from "./tool.js";
import type { ContextConnectionWorkspaceItem } from "./types.js";

/**
 * `context_connections` with project parents (private-repo/1p/plans/projects/sections/07-project-parents.md
 * C7): what the Knowledge page reads and the one write it gets. Hostile
 * inputs go at the boundary; the rows never materialise anything.
 */

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-connections-inheritance-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  vi.stubEnv("WORKSPACE_BASE_PATH", join(directory, "workspaces"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  setSystemAgentIds([]);
  clearContextConnectionsServiceForTests();
});

afterEach(() => {
  clearContextConnectionsServiceForTests();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function standaloneWorkspace(id: string): string {
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt, kind)
       VALUES (?, ?, ?, NULL, ?, 0, ?, ?, 'workspace')`,
    )
    .run(id, id, id, join(directory, id), now, now);
  return id;
}

/** A shared Memory Space of the instance's own, whose registry id is its slug: a memory setting names a space that exists. */
function sharedSpace(id: string): string {
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (slug, memory_id, workspace_path, system_root, access_json, created_at, updated_at, space_kind)
       VALUES (?, ?, ?, ?, '{"audience":"internal","owners":[],"agents":{}}', ?, ?, 'shared')`,
    )
    .run(id, id, join(directory, "workspaces"), join(directory, "workspaces", id), now, now);
  return id;
}

function tree() {
  const g1 = createProject({ name: "Northwind Holding" });
  const europe = createProject({ name: "Europe", parentId: g1.id });
  const acme = createProject({ name: "Acme Ltd", parentId: europe.id });
  setProjectLink({
    projectId: g1.id,
    entityType: "workspace",
    entityId: standaloneWorkspace("ws-group"),
    access: "manage",
  });
  setProjectLink({
    projectId: europe.id,
    entityType: "workspace",
    entityId: standaloneWorkspace("ws-europe"),
    access: "use",
  });
  setProjectLink({
    projectId: acme.id,
    entityType: "workspace",
    entityId: standaloneWorkspace("ws-acme"),
    access: "manage",
  });
  standaloneWorkspace("ws-spare");
  return { g1, europe, acme };
}

async function workspaces(projectId: string, membership: "linked" | "available" | "all" = "linked") {
  const service = await getContextConnectionsService();
  const result = await service.inspect({ project: projectId, kind: "workspaces", membership }, { actor: "test" });
  return result.items as ContextConnectionWorkspaceItem[];
}

async function update(input: Record<string, unknown>) {
  const service = await getContextConnectionsService();
  return service.inheritanceUpdate(input as never, { actor: "test" });
}

describe("context_connections with project parents", () => {
  it("inspect shows from_project rows nearest first with ceiling and setting", async () => {
    const { g1, europe, acme } = tree();
    await update({ project: europe.id, itemType: "workspace", itemId: "ws-group", access: "use" });

    const rows = await workspaces(acme.id);
    expect(rows.map((row) => [row.id, row.membership])).toEqual([
      ["ws-acme", "direct"],
      ["ws-europe", "from_project"],
      ["ws-group", "from_project"],
    ]);
    expect(rows[1]).toMatchObject({
      linked: true,
      membershipMutable: false,
      linkPolicy: "use",
      fromProject: {
        projectId: europe.id,
        projectName: "Europe",
        depth: 1,
        access: "use",
        ceiling: "use",
        setting: null,
      },
    });
    expect(rows[2]).toMatchObject({
      fromProject: {
        projectId: g1.id,
        projectName: "Northwind Holding",
        depth: 2,
        access: "use",
        ceiling: "use",
        ceilingProjectId: europe.id,
        ceilingProjectName: "Europe",
      },
    });
    // Acme has no sub-projects: no pass-on switch. G1 and Europe have one.
    expect(rows.some((row) => "passOn" in row)).toBe(false);
    expect((await workspaces(g1.id)).find((row) => row.id === "ws-group")).toMatchObject({
      membership: "direct",
      passOn: true,
    });
    expect((await workspaces(europe.id)).find((row) => row.id === "ws-group")).toMatchObject({
      membership: "from_project",
      passOn: true,
      fromProject: { setting: "use", ceiling: "manage", ceilingProjectName: "Northwind Holding" },
    });
    // Nothing was written into a child's rows.
    expect(listLinksForProject(acme.id, "workspace").map((link) => link.entityId)).toEqual(["ws-acme"]);
  });

  it("removed rows stay in the linked filter with access none and never show as available", async () => {
    const { acme } = tree();
    await update({ project: acme.id, itemType: "workspace", itemId: "ws-europe", access: "none" });
    expect((await workspaces(acme.id)).find((row) => row.id === "ws-europe")).toMatchObject({
      linked: false,
      membership: "from_project",
      fromProject: { access: "none", setting: "none" },
    });
    expect((await workspaces(acme.id, "available")).map((row) => row.id)).toEqual(["ws-spare"]);
    // Show brings it back: the setting returns to following the level above.
    // At a `use` ceiling, `use` is following it; at a `manage` ceiling, `manage` is.
    await update({ project: acme.id, itemType: "workspace", itemId: "ws-europe", access: "use" });
    expect((await workspaces(acme.id)).find((row) => row.id === "ws-europe")).toMatchObject({
      linked: true,
      fromProject: { setting: null },
    });
    await update({ project: acme.id, itemType: "workspace", itemId: "ws-group", access: "none" });
    await update({ project: acme.id, itemType: "workspace", itemId: "ws-group", access: "manage" });
    expect((await workspaces(acme.id)).find((row) => row.id === "ws-group")).toMatchObject({
      linked: true,
      linkPolicy: "manage",
    });
    expect(exportKnowledgeSettings()).toEqual([]);
  });

  it("the totals leave out a row the project stopped getting, even a Global one, and ignore the filter", async () => {
    const { acme } = tree();
    const inspected = async (membership: "linked" | "available" | "all") =>
      (await getContextConnectionsService()).inspect(
        { project: acme.id, kind: "workspaces", membership },
        { actor: "test" },
      );

    // Its own row, two from above, one unconnected.
    expect((await inspected("all")).totals).toEqual({ linked: 3, all: 4 });

    // Europe's row is switched off here: the list folds it into a line, so it is
    // neither in the project nor among the rows. The linked filter still lists
    // it, which is why `total` and `totals.linked` differ.
    await update({ project: acme.id, itemType: "workspace", itemId: "ws-europe", access: "none" });
    const linked = await inspected("linked");
    expect(linked.items.map((row) => row.id)).toContain("ws-europe");
    expect(linked.total).toBe(3);
    expect(linked.totals).toEqual({ linked: 2, all: 3 });
    const available = await inspected("available");
    expect(available.total).toBe(1);
    expect(available.totals).toEqual({ linked: 2, all: 3 });

    // A removed row Global still reaches is `linked`, and still folds away.
    setGlobalLink({ entityType: "workspace", entityId: "ws-group", access: "use" });
    await update({ project: acme.id, itemType: "workspace", itemId: "ws-group", access: "none" });
    const row = (await workspaces(acme.id, "all")).find((item) => item.id === "ws-group");
    expect(row).toMatchObject({ linked: true, membership: "from_project", fromProject: { access: "none" } });
    expect((await inspected("all")).totals).toEqual({ linked: 1, all: 2 });

    // Show brings both back.
    await update({ project: acme.id, itemType: "workspace", itemId: "ws-europe", access: "use" });
    await update({ project: acme.id, itemType: "workspace", itemId: "ws-group", access: "use" });
    expect((await inspected("linked")).totals).toEqual({ linked: 3, all: 4 });
  });

  it("an item that is Global and connected to a parent keeps the parent's control on both pages", async () => {
    const { g1, europe, acme } = tree();
    setGlobalLink({ entityType: "workspace", entityId: "ws-group", access: "use" });

    // Northwind Holding's own row: still its own, Global too, with its pass-on switch.
    expect((await workspaces(g1.id)).find((row) => row.id === "ws-group")).toMatchObject({
      membership: "direct",
      global: true,
      passOn: true,
    });
    // Europe and Acme get manage from Northwind Holding, more than Global's use: the
    // row is from Northwind Holding, keeps its Global policy, and has the control.
    for (const projectId of [europe.id, acme.id]) {
      expect((await workspaces(projectId)).find((row) => row.id === "ws-group")).toMatchObject({
        linked: true,
        membership: "from_project",
        global: true,
        globalLinkPolicy: "use",
        linkPolicy: "manage",
        fromProject: { projectId: g1.id, access: "manage", ceiling: "manage" },
      });
    }
    expect((await workspaces(europe.id)).find((row) => row.id === "ws-group")).toMatchObject({ passOn: true });

    // Removed below, the row still says Global reaches it.
    await update({ project: acme.id, itemType: "workspace", itemId: "ws-group", access: "none" });
    expect((await workspaces(acme.id)).find((row) => row.id === "ws-group")).toMatchObject({
      linked: true,
      membership: "from_project",
      linkPolicy: "use",
      fromProject: { access: "none" },
    });

    // Global manage already gives everything Northwind Holding could: a plain Global row.
    setGlobalLink({ entityType: "workspace", entityId: "ws-group", access: "manage" });
    const plain = (await workspaces(acme.id)).find((row) => row.id === "ws-group");
    expect(plain).toMatchObject({ membership: "inherited", global: true, linkPolicy: "manage" });
    expect(plain).not.toHaveProperty("fromProject");
    expect((await workspaces(g1.id)).find((row) => row.id === "ws-group")).toMatchObject({ passOn: true });
  });

  it("a project's own default Workspace row starts Not passed on, and switching it on passes it on", async () => {
    const { g1, europe } = tree();
    setProjectLink({
      projectId: g1.id,
      entityType: "workspace",
      entityId: standaloneWorkspace("ws-g1-files"),
      access: "manage",
    });
    setProjectDefaultWorkspace(g1.id, "ws-g1-files");

    const g1Row = async () => (await workspaces(g1.id)).find((row) => row.id === "ws-g1-files");
    // The switch is off and the row carries the chip's state; the other row stays on.
    expect(await g1Row()).toMatchObject({ membership: "direct", passOn: false });
    expect((await workspaces(g1.id)).find((row) => row.id === "ws-group")).toMatchObject({ passOn: true });
    expect((await workspaces(europe.id)).map((row) => row.id)).not.toContain("ws-g1-files");

    const on = await update({ project: g1.id, itemType: "workspace", itemId: "ws-g1-files", passOn: true });
    expect(on).toMatchObject({ ok: true, passOn: true });
    expect(await g1Row()).toMatchObject({ passOn: true });
    expect((await workspaces(europe.id)).find((row) => row.id === "ws-g1-files")).toMatchObject({
      membership: "from_project",
      fromProject: { projectId: g1.id, access: "manage" },
      passOn: true,
    });
    expect(exportKnowledgeSettings()).toEqual([
      expect.objectContaining({ projectId: g1.id, itemId: "ws-g1-files", passOn: true }),
    ]);

    // Off again is the default: the row goes and the chip comes back.
    await update({ project: g1.id, itemType: "workspace", itemId: "ws-g1-files", passOn: false });
    expect(exportKnowledgeSettings()).toEqual([]);
    expect(await g1Row()).toMatchObject({ passOn: false });
  });

  it("on the All filter, rows from above come before the unconnected ones; a top-level project keeps today's order", async () => {
    const { g1, acme } = tree();
    expect((await workspaces(acme.id, "all")).map((row) => [row.id, row.membership])).toEqual([
      ["ws-acme", "direct"],
      ["ws-europe", "from_project"],
      ["ws-group", "from_project"],
      ["ws-spare", "available"],
    ]);
    expect((await workspaces(g1.id, "all")).map((row) => row.id)).toEqual([
      "ws-acme",
      "ws-europe",
      "ws-group",
      "ws-spare",
    ]);
  });

  it("inheritance_update refuses manage above the ceiling, unknown items, path-like, oversized and control-character ids, and items the project does not have", async () => {
    const { g1, europe, acme } = tree();
    const refused = (input: Record<string, unknown>) => expect(update(input)).rejects;

    // The sentence names the level that sets the ceiling and the project
    // asking, in the Knowledge page's words; the live run said "this project".
    await refused({ project: acme.id, itemType: "workspace", itemId: "ws-europe", access: "manage" }).toMatchObject({
      code: "project_knowledge_access_above_parent",
      message: "Europe only uses these files, so Acme Ltd can't update them.",
    });
    setProjectLink({ projectId: europe.id, entityType: "memory", entityId: sharedSpace("brand-tone"), access: "use" });
    await refused({ project: acme.id, itemType: "memory", itemId: "brand-tone", access: "manage" }).toMatchObject({
      code: "project_knowledge_access_above_parent",
      message: "Europe only uses this as knowledge, so Acme Ltd can't update it.",
    });
    // A memory setting is written only for a memory space: an id that names none writes no row.
    await refused({
      project: europe.id,
      itemType: "memory",
      itemId: "no-such-space",
      searchMode: "named",
    }).toMatchObject({ code: "memory_space_not_found" });
    expect(exportKnowledgeSettings().filter((row) => row.itemId === "no-such-space")).toEqual([]);
    await refused({ project: acme.id, itemType: "agent", itemId: "ws-europe", access: "use" }).toMatchObject({
      code: "project_knowledge_item_invalid",
    });
    for (const itemId of ["", "   ", "x".repeat(513), "ws\u0000europe", "ws\neurope", "ws\u2028europe"]) {
      await refused({ project: acme.id, itemType: "workspace", itemId, access: "none" }).toMatchObject({
        code: "project_knowledge_item_invalid",
      });
    }
    for (const itemId of ["../ws-europe", "/etc/passwd", "..%2fws-europe", "WS-EUROPE", "ws-unknown"]) {
      await refused({ project: acme.id, itemType: "workspace", itemId, access: "none" }).toMatchObject({
        code: "project_knowledge_item_not_inherited",
      });
      await refused({ project: acme.id, itemType: "workspace", itemId, passOn: false }).toMatchObject({
        code: "project_knowledge_item_not_connected",
      });
    }
    // Nothing flows up: a parent has nothing to take of its child's item.
    await refused({ project: g1.id, itemType: "workspace", itemId: "ws-acme", access: "use" }).toMatchObject({
      code: "project_knowledge_item_not_inherited",
    });
    // A top-level project inherits nothing at all.
    await refused({ project: g1.id, itemType: "workspace", itemId: "ws-group", access: "none" }).toMatchObject({
      code: "project_knowledge_item_not_inherited",
    });
    await refused({ project: acme.id, itemType: "workspace", itemId: "ws-europe" }).toMatchObject({
      code: "project_knowledge_setting_required",
    });
    await refused({ project: acme.id, itemType: "workspace", itemId: "ws-europe", access: "owner" }).toMatchObject({
      code: "project_knowledge_setting_required",
    });
    await refused({ project: europe.id, itemType: "workspace", itemId: "ws-group", passOn: "no" }).toMatchObject({
      code: "project_knowledge_setting_required",
    });
    expect(exportKnowledgeSettings()).toEqual([]);
  });

  it("bulk_update cannot remove an inherited-only row, and an ensure it already satisfies writes nothing", async () => {
    const { acme } = tree();
    const service = await getContextConnectionsService();
    await expect(
      service.bulkUpdate(
        { project: acme.id, workspaceIds: ["ws-group"], membershipAction: "remove" },
        { actor: "test" },
      ),
    ).rejects.toMatchObject({
      // Like every bulk_update refusal, the request is validation_failed and
      // the cause is the issue's code; the first issue's sentence leads.
      code: "validation_failed",
      message:
        "Workspace ws-group comes from a project above Acme Ltd. Use inheritance_update with access none to stop getting it here.",
      issues: [expect.objectContaining({ code: "project_knowledge_inherited_row", entityId: "ws-group" })],
    });
    const ensured = await service.bulkUpdate(
      { project: acme.id, workspaceIds: ["ws-group"], membershipAction: "ensure", linkPolicy: "use" },
      { actor: "test" },
    );
    expect(ensured.summary).toMatchObject({ updated: 0, unchanged: 1 });
    expect(listLinksForProject(acme.id, "workspace").map((link) => link.entityId)).toEqual(["ws-acme"]);
  });

  it("an update emits context_connections.updated for the project and its descendants", async () => {
    const { g1, europe, acme } = tree();
    const events: DomainEvent[] = [];
    const stop = subscribeDomainEvents((event) => events.push(event));
    try {
      const result = await update({ project: g1.id, itemType: "workspace", itemId: "ws-group", passOn: false });
      expect(result).toMatchObject({ ok: true, projectId: g1.id, passOn: false, access: null });
      expect(result.affectedProjectIds.toSorted()).toEqual([g1.id, europe.id, acme.id].toSorted());
      await vi.waitFor(() => expect(events.some((event) => event.type === "context_connections.updated")).toBe(true));
    } finally {
      stop();
    }
    const event = events.find((candidate) => candidate.type === "context_connections.updated");
    expect(event?.payload).toMatchObject({ action: "inheritance_update", itemType: "workspace", itemId: "ws-group" });
    const projectIds = event?.payload?.projectIds;
    expect(
      Array.isArray(projectIds)
        ? projectIds.filter((id): id is string => typeof id === "string").toSorted()
        : projectIds,
    ).toEqual([g1.id, europe.id, acme.id].toSorted());
    expect((await workspaces(acme.id)).map((row) => row.id)).toEqual(["ws-acme", "ws-europe"]);
    expect((await workspaces(g1.id)).find((row) => row.id === "ws-group")).toMatchObject({ passOn: false });
  });

  it("the agent tool's inheritance_update matches the RPC", async () => {
    const { europe, acme } = tree();
    const tool = createContextConnectionsTool("main", undefined, undefined, () => acme.id);
    const toolResult = await tool.execute("call", {
      action: "inheritance_update",
      item_type: "workspace",
      item_id: "ws-europe",
      inherited_access: "none",
    });
    const fromTool = JSON.parse(toolResult.content[0].text) as Record<string, unknown>;

    let fromRpc: { ok: boolean; payload?: unknown } | undefined;
    await contextConnectionsHandlers["context_connections.inheritance_update"]({
      params: { project: acme.id, itemType: "workspace", itemId: "ws-europe", access: "none" },
      respond: (ok: boolean, payload?: unknown) => {
        fromRpc = { ok, payload };
      },
    } as never);
    expect(fromRpc?.ok).toBe(true);
    expect(fromTool).toEqual(fromRpc?.payload);
    expect(fromTool).toMatchObject({ projectId: acme.id, itemId: "ws-europe", access: "none" });

    const refusedTool = await tool.execute("call", {
      action: "inheritance_update",
      item_type: "workspace",
      item_id: "ws-europe",
      inherited_access: "manage",
      project: europe.id,
    });
    expect(JSON.parse(refusedTool.content[0].text)).toMatchObject({
      ok: false,
      error: "project_knowledge_item_not_inherited",
    });
  });
});
