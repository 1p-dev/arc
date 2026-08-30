import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeEasyDb, setEasyDbPathForTests } from "../../easy-db/database.js";
import { listGatewayMethods } from "../server-methods-list.js";
import {
  DEFAULT_PROJECT_ID,
  setSessionProjectId,
  setSystemAgentIds,
} from "../../projects/store.js";
import { projectsHandlers } from "./projects.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "easy-project-rpc-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closeEasyDb();
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

async function call(method: string, params: Record<string, unknown> = {}) {
  let result: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
  await projectsHandlers[method]!({
    params,
    respond: (ok: boolean, payload?: unknown, error?: { message?: string }) => {
      result = { ok, payload, error };
    },
  } as never);
  return result!;
}

describe("project gateway handlers", () => {
  it("exposes the complete core RPC surface", () => {
    expect(Object.keys(projectsHandlers)).toEqual([
      "project.list",
      "project.pin.set",
      "project.get",
      "project.create",
      "project.update",
      "project.delete",
      "project.link",
      "project.unlink",
      "project.links.list",
      "project.members.list",
      "project.membership.get",
      "project.entity.created",
      "project.entity.deleted",
      "project.entities.reconcile",
    ]);
    expect(listGatewayMethods()).toEqual(expect.arrayContaining(Object.keys(projectsHandlers)));
  });

  it("round-trips CRUD and membership envelopes", async () => {
    const created = await call("project.create", {
      name: "RPC",
      avatar: { kind: "icon", value: "lucide:bot" },
    });
    expect(created).toMatchObject({
      ok: true,
      payload: { project: { name: "RPC", avatar: { kind: "icon", value: "lucide:bot" } } },
    });
    const projectId = (created.payload as { project: { id: string } }).project.id;
    expect(await call("project.pin.set", { projectId, pinned: true })).toEqual({
      ok: true,
      payload: { ok: true, projectId, pinned: true },
      error: undefined,
    });
    expect(await call("project.list")).toMatchObject({
      ok: true,
      payload: { pinnedProjectIds: [projectId] },
    });
    expect(await call("project.update", {
      projectId,
      avatar: { kind: "icon", value: "lucide:brain" },
    })).toMatchObject({
      ok: true,
      payload: { project: { avatar: { kind: "icon", value: "lucide:brain" } } },
    });
    expect(await call("project.update", {
      projectId,
      avatar: { kind: "icon", value: "lucide:unknown" },
    })).toMatchObject({
      ok: false,
      error: { message: "invalid_project_avatar_icon" },
    });
    expect(await call("project.update", {
      projectId,
      avatar: { kind: "image", value: "fake-revision" },
    })).toMatchObject({
      ok: false,
      error: { message: "project_avatar_image_http_required" },
    });
    expect(await call("project.link", {
      projectId,
      entityType: "flow",
      entityId: "workspace::flow",
    })).toMatchObject({ ok: true, payload: { ok: true } });
    expect(await call("project.members.list", {
      projectId,
      entityType: "flow",
    })).toEqual({
      ok: true,
      payload: {
        entityIds: ["workspace::flow"],
        linkedEntityIds: ["workspace::flow"],
      },
      error: undefined,
    });
    expect(await call("project.membership.get", {
      entityType: "flow",
      entityId: "workspace::flow",
    })).toEqual({
      ok: true,
      payload: { projectIds: [projectId] },
      error: undefined,
    });
    expect(await call("project.members.list", {
      projectId: DEFAULT_PROJECT_ID,
      entityType: "flow",
    })).toEqual({
      ok: true,
      payload: {
        entityIds: [],
        linkedEntityIds: ["workspace::flow"],
      },
      error: undefined,
    });
    expect(await call("project.unlink", {
      projectId,
      entityType: "flow",
      entityId: "workspace::flow",
    })).toMatchObject({ ok: true });
    expect(await call("project.delete", { projectId })).toMatchObject({ ok: true });
  });

  it("resolves creation from a chat and reconciles external entities", async () => {
    const created = await call("project.create", { name: "Inherited" });
    const projectId = (created.payload as { project: { id: string } }).project.id;
    setSessionProjectId("agent:main:chat", projectId);
    expect(await call("project.entity.created", {
      entityType: "scheduled_task",
      entityId: "cron-1",
      sessionKey: "agent:main:chat",
    })).toMatchObject({ ok: true, payload: { projectIds: [projectId] } });
    expect(await call("project.entities.reconcile", {
      entityType: "contact_list",
      entityIds: ["list-1", "list-2"],
    })).toMatchObject({ ok: true, payload: { linked: 2 } });
    expect(await call("project.entity.deleted", {
      entityType: "scheduled_task",
      entityId: "cron-1",
    })).toMatchObject({ ok: true, payload: { deleted: 1 } });
  });

  it("returns stable validation errors and protects Default Project", async () => {
    expect(await call("project.get", {})).toMatchObject({
      ok: false,
      error: { message: "project_id_required" },
    });
    // verify-44: `project.get` was the one refusal of the six whose CODE rode
    // in the frame's `message` field, leaving nowhere to put a sentence. It
    // answers the way the clean refusals do now -- the token is the code, the
    // sentence is the message -- so nothing that was on the wire has left it.
    // `project.pin.set` below still answers the frame form for the same
    // condition; verify-44 audited what callers see and named only this one.
    expect(await call("project.get", { projectId: "missing" })).toMatchObject({
      ok: false,
      payload: { error: "project_not_found", message: "Project missing not found." },
    });
    expect(await call("project.pin.set", { projectId: DEFAULT_PROJECT_ID })).toMatchObject({
      ok: false,
      error: { message: "project_pinned_required" },
    });
    expect(await call("project.pin.set", { projectId: "missing", pinned: true })).toMatchObject({
      ok: false,
      error: { message: "project_not_found" },
    });
    expect(await call("project.link", {
      projectId: DEFAULT_PROJECT_ID,
      entityType: "contact",
      entityId: "contact-1",
    })).toMatchObject({ ok: false, error: { message: "invalid_project_entity_type" } });
    for (const entityType of ["memory", "workspace"]) {
      expect(await call("project.link", {
        projectId: DEFAULT_PROJECT_ID,
        entityType,
        entityId: `${entityType}-1`,
      })).toMatchObject({
        ok: false,
        error: { message: "context_connections_required_for_project_resource" },
      });
      expect(await call("project.unlink", {
        projectId: DEFAULT_PROJECT_ID,
        entityType,
        entityId: `${entityType}-1`,
      })).toMatchObject({
        ok: false,
        error: { message: "context_connections_required_for_project_resource" },
      });
      expect(await call("project.entity.created", {
        projectId: DEFAULT_PROJECT_ID,
        entityType,
        entityId: `${entityType}-1`,
      })).toMatchObject({
        ok: false,
        error: { message: "context_connections_required_for_project_resource" },
      });
      expect(await call("project.entities.reconcile", {
        entityType,
        entityIds: [`${entityType}-1`],
      })).toMatchObject({
        ok: false,
        error: { message: "context_connections_required_for_project_resource" },
      });
    }
    expect(await call("project.delete", { projectId: DEFAULT_PROJECT_ID })).toMatchObject({
      ok: false,
      error: { message: "cannot_delete_default_project" },
    });
    expect(await call("project.update", {
      projectId: DEFAULT_PROJECT_ID,
      name: "Renamed",
    })).toMatchObject({
      ok: false,
      error: { message: "cannot_rename_default_project" },
    });
  });

  it("moves single-project entities and rejects derived agent mutations", async () => {
    const one = await call("project.create", { name: "One" });
    const two = await call("project.create", { name: "Two" });
    const oneId = (one.payload as { project: { id: string } }).project.id;
    const twoId = (two.payload as { project: { id: string } }).project.id;
    await call("project.link", { projectId: oneId, entityType: "job", entityId: "job-1" });
    await call("project.link", { projectId: twoId, entityType: "job", entityId: "job-1" });
    expect(await call("project.membership.get", {
      entityType: "job",
      entityId: "job-1",
    })).toMatchObject({
      ok: true,
      payload: { projectIds: [twoId] },
    });

    setSystemAgentIds(["coordinator"]);
    expect(await call("project.link", {
      projectId: oneId,
      entityType: "agent",
      entityId: "coordinator",
    })).toMatchObject({ ok: false, error: { message: "project_entity_membership_immutable" } });
    expect(await call("project.unlink", {
      projectId: DEFAULT_PROJECT_ID,
      entityType: "agent",
      entityId: "passthrough",
    })).toMatchObject({ ok: false, error: { message: "project_entity_membership_immutable" } });
  });
});
