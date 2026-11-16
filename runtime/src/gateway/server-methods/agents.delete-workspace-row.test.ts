// An agent deleted over RPC takes its workspace row with it, files kept or not.
//
// `agents.delete` pruned the config and trashed (or kept) the files, and left
// the agent's `kind='agent'` row in `workspaces` for good: nothing at boot
// removes a row whose agent is gone. Re-create the same id with a different
// workspace and `ensureAgentWorkspaces` found the old row and kept it, so
// `getAgentWorkspacePathSync` answered the OLD directory
// (`engram/inbox/2026-09-21-agents-delete-leaves-workspace-row.md`).
//
// REAL, EVERYWHERE, as in `agents.create-workspace-row.test.ts`: both handlers,
// the config I/O on a booted-gateway fixture, the workspace manager and the
// orchestration store under the fixture's state dir. The answer is read through
// the doors the callers use.
import fsSync from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { seedStoredRecord, storedRecordLeftovers } from "../../agents/agent-record/stored-record.test-helpers.js";
import { loadAgentTitleCache } from "../../agents/registry/title.js";
import { loadAgentOwnershipCache } from "../../agents/sandbox/ownership.js";
import { loadToolConfigCache } from "../../agents/tools/registry/agent-tool-config.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { closeOrchestrationDb, getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { createProject, ensureEntityLinked, listProjectsForEntity } from "../../projects/store.js";
import { respondRefusals, withBootedGateway } from "../../test-utils/booted-gateway-config.js";
import { getAgentWorkspaceIdSync, getAgentWorkspacePathSync } from "../../workspaces/manager.js";
import { agentsHandlers } from "./agents.js";

function call(method: "agents.create" | "agents.delete", params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = agentsHandlers[method];
  if (!handler) {
    throw new Error(`${method} handler is unavailable`);
  }
  const promise = handler({
    req: { type: "req", id: crypto.randomUUID(), method },
    params,
    client: null,
    isWebchatConnect: () => false,
    respond,
    context: {} as never,
  });
  return { promise, respond };
}

async function succeed(method: "agents.create" | "agents.delete", params: Record<string, unknown>): Promise<void> {
  const { promise, respond } = call(method, params);
  await promise;
  expect(respondRefusals(respond)).toEqual([]);
  expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, agentId: "work" }), undefined);
}

/** Every row that names this agent, whatever its kind, asked of the table itself. */
function rowsFor(agentId: string): unknown[] {
  return getOrchestrationDb().prepare("SELECT id FROM workspaces WHERE agentId = ?").all(agentId);
}

async function withBootedGatewayAndStore(run: (params: { root: string }) => Promise<void>): Promise<void> {
  await withBootedGateway(async ({ root }) => {
    try {
      await run({ root });
    } finally {
      closeOrchestrationDb();
      closePlayerOneDb();
    }
  });
}

describe("agents.delete removes the agent's workspace row", () => {
  it("takes the row even when it keeps the files", async () => {
    await withBootedGatewayAndStore(async ({ root }) => {
      const workspace = path.join(root, "workspace-work");
      await succeed("agents.create", { name: "Work", workspace });
      // THE CONTROL: the row is really there to be taken.
      expect(getAgentWorkspaceIdSync("work")).not.toBeNull();

      await succeed("agents.delete", { agentId: "work", deleteFiles: false });

      expect(getAgentWorkspaceIdSync("work")).toBeNull();
      expect(rowsFor("work")).toEqual([]);
      // The files were the caller's to keep, and they are kept.
      expect(fsSync.existsSync(workspace)).toBe(true);
    });
  });

  it("lets the same id come back with a different workspace, and answers the new one", async () => {
    await withBootedGatewayAndStore(async ({ root }) => {
      const first = path.join(root, "workspace-first");
      const second = path.join(root, "workspace-second");
      await succeed("agents.create", { name: "Work", workspace: first });
      expect(getAgentWorkspacePathSync("work")).toBe(first);

      await succeed("agents.delete", { agentId: "work" });
      await succeed("agents.create", { name: "Work", workspace: second });

      expect(getAgentWorkspacePathSync("work")).toBe(second);
      expect(rowsFor("work")).toHaveLength(1);
    });
  });

  it("takes its project memberships too, so no project lists or counts it, and a re-created id inherits none (#875)", async () => {
    await withBootedGatewayAndStore(async ({ root }) => {
      const workspace = path.join(root, "workspace-work");
      await succeed("agents.create", { name: "Work", workspace });
      const project = createProject({ name: "Shakedown" });
      // As the dashboard does when it creates an agent in a project.
      ensureEntityLinked("agent", "work", [project.id]);
      // THE CONTROL: the membership is really there to be taken.
      expect(listProjectsForEntity("agent", "work").map((row) => row.id)).toContain(project.id);

      await succeed("agents.delete", { agentId: "work", deleteFiles: false });
      expect(listProjectsForEntity("agent", "work").map((row) => row.id)).not.toContain(project.id);

      await succeed("agents.create", { name: "Work", workspace });
      expect(listProjectsForEntity("agent", "work").map((row) => row.id)).not.toContain(project.id);
    });
  });

  it("leaves no place naming the agent, in either database or in plugin-state.json, files kept or not", async () => {
    // The RPC took the catalogue rows, the profile row and the tool override,
    // and left the agent's owner, title, preload list and usage count in
    // plugin-state.json for the next agent of the id.
    for (const deleteFiles of [false, true]) {
      await withBootedGatewayAndStore(async ({ root }) => {
        vi.spyOn(console, "log").mockImplementation(() => {});
        loadToolConfigCache();
        loadAgentOwnershipCache();
        loadAgentTitleCache();
        await succeed("agents.create", { name: "Work", workspace: path.join(root, "workspace-work") });
        await seedStoredRecord("work");
        // THE CONTROL: the places really name it before the delete.
        expect(storedRecordLeftovers("work")).toEqual(
          expect.arrayContaining([
            "plugin_state.toolConfig",
            "plugin_state.ownerAgent",
            "plugin_state.agentTitle",
            "plugin_state.preloadSkills",
            "plugin_state.agentUsage",
            "profile_row",
            "tags",
            "applied_updates",
            "workspace_rows",
            "project_links",
            "contact_card",
          ]),
        );

        await succeed("agents.delete", { agentId: "work", deleteFiles });

        expect(storedRecordLeftovers("work")).toEqual([]);
      });
    }
  });
});
