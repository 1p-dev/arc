import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onAppsChanged } from "../../apps/events.js";
import { createAppsRail } from "../../apps/rail-store.js";
import { APP_RAIL_PREFS_KEY } from "../../apps/rail.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  DEFAULT_PROJECT_ID,
  listPinnedProjectIds,
  setProjectPinned,
  setSessionProjectId,
  setSystemAgentIds,
} from "../../projects/store.js";
import { readUiPrefs, updateUiPref } from "../../ui-prefs/store.js";
import { listGatewayMethods } from "../server-methods-list.js";
import { projectsHandlers } from "./projects.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-project-rpc-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

async function call(method: string, params: Record<string, unknown> = {}) {
  let result: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
  await projectsHandlers[method]({
    params,
    respond: (ok: boolean, payload?: unknown, error?: { message?: string }) => {
      result = { ok, payload, error };
    },
  } as never);
  return result!;
}

/**
 * verify-44 named `project.get`, which was fixed alone and left this file
 * answering the same condition two different ways. The coordinator ruled for
 * consistency (2026-08-30): every `project_not_found` site answers the clean
 * form -- the token as the code, a sentence as the message -- and `fail()`
 * owns that shape so the sites cannot drift apart again.
 *
 * Pinned per site, because "every site" is the ruling and a single case would
 * not notice a handler that stopped passing its projectId through.
 */
describe("every project_not_found site answers the same clean shape", () => {
  const sites: Array<[method: string, params: Record<string, unknown>]> = [
    ["project.get", {}],
    ["project.pin.set", { pinned: true }],
    ["project.update", { name: "Renamed" }],
    ["project.delete", {}],
    ["project.unlink", { entityType: "agent", entityId: "agent-1" }],
    ["project.links.list", {}],
  ];

  it.each(sites)("%s names the project it could not find", async (method, params) => {
    const result = await call(method, { projectId: "ghost-project", ...params });

    expect(result.ok).toBe(false);
    expect(result.payload).toEqual({
      error: "project_not_found",
      message: "Project ghost-project not found.",
    });
    // The token is the CODE now, not the frame's message. A caller branching on
    // it is unaffected; one reading the message gets a sentence.
    expect(result.error).toBeUndefined();
  });

  // The control. Without it the shape could be produced for everything and the
  // cases above would still pass: the file's other refusals keep the frame form
  // this module has always used for its validation vocabulary.
  it("leaves the validation vocabulary on the frame, unchanged", async () => {
    expect(await call("project.get", {})).toMatchObject({
      ok: false,
      error: { message: "project_id_required" },
    });
    expect(await call("project.link", { projectId: "ghost-project" })).toMatchObject({
      ok: false,
      error: { message: "project_entity_id_required" },
    });
    // `project.link` and `project.members.list` are deliberately NOT in the
    // table above: neither reaches `requireProject` for a missing project --
    // link validates the assignment and members.list reads a membership set --
    // so neither can produce project_not_found to pin. Recorded rather than
    // forced, and the entity-type refusal below is what they answer instead.
    expect(await call("project.members.list", { projectId: "ghost-project", entityType: "contact" })).toMatchObject({
      ok: false,
      error: { message: "invalid_project_entity_type" },
    });
  });
});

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
      "project.chatProjects.get",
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
    expect(
      await call("project.update", {
        projectId,
        avatar: { kind: "icon", value: "lucide:brain" },
      }),
    ).toMatchObject({
      ok: true,
      payload: { project: { avatar: { kind: "icon", value: "lucide:brain" } } },
    });
    expect(
      await call("project.update", {
        projectId,
        avatar: { kind: "icon", value: "lucide:unknown" },
      }),
    ).toMatchObject({
      ok: false,
      error: { message: "invalid_project_avatar_icon" },
    });
    expect(
      await call("project.update", {
        projectId,
        avatar: { kind: "image", value: "fake-revision" },
      }),
    ).toMatchObject({
      ok: false,
      error: { message: "project_avatar_image_http_required" },
    });
    expect(
      await call("project.link", {
        projectId,
        entityType: "flow",
        entityId: "workspace::flow",
      }),
    ).toMatchObject({ ok: true, payload: { ok: true } });
    expect(
      await call("project.members.list", {
        projectId,
        entityType: "flow",
      }),
    ).toEqual({
      ok: true,
      payload: {
        entityIds: ["workspace::flow"],
        linkedEntityIds: ["workspace::flow"],
      },
      error: undefined,
    });
    expect(
      await call("project.membership.get", {
        entityType: "flow",
        entityId: "workspace::flow",
      }),
    ).toEqual({
      ok: true,
      payload: { projectIds: [projectId] },
      error: undefined,
    });
    expect(
      await call("project.members.list", {
        projectId: DEFAULT_PROJECT_ID,
        entityType: "flow",
      }),
    ).toEqual({
      ok: true,
      payload: {
        entityIds: [],
        linkedEntityIds: ["workspace::flow"],
      },
      error: undefined,
    });
    expect(
      await call("project.unlink", {
        projectId,
        entityType: "flow",
        entityId: "workspace::flow",
      }),
    ).toMatchObject({ ok: true });
    expect(await call("project.delete", { projectId })).toMatchObject({ ok: true });
  });

  it("resolves creation from a chat and reconciles external entities", async () => {
    const created = await call("project.create", { name: "Inherited" });
    const projectId = (created.payload as { project: { id: string } }).project.id;
    setSessionProjectId("agent:main:chat", projectId);
    expect(
      await call("project.entity.created", {
        entityType: "scheduled_task",
        entityId: "cron-1",
        sessionKey: "agent:main:chat",
      }),
    ).toMatchObject({ ok: true, payload: { projectIds: [projectId] } });
    expect(
      await call("project.entities.reconcile", {
        entityType: "contact_list",
        entityIds: ["list-1", "list-2"],
      }),
    ).toMatchObject({ ok: true, payload: { linked: 2 } });
    expect(
      await call("project.entity.deleted", {
        entityType: "scheduled_task",
        entityId: "cron-1",
      }),
    ).toMatchObject({ ok: true, payload: { deleted: 1 } });
  });

  it("returns stable validation errors and protects Default Project", async () => {
    expect(await call("project.get", {})).toMatchObject({
      ok: false,
      error: { message: "project_id_required" },
    });

    expect(await call("project.pin.set", { projectId: DEFAULT_PROJECT_ID })).toMatchObject({
      ok: false,
      error: { message: "project_pinned_required" },
    });
    // project_not_found moved to the clean payload form for EVERY site in this
    // file; the per-site pins are in their own describe below.
    expect(
      await call("project.link", {
        projectId: DEFAULT_PROJECT_ID,
        entityType: "contact",
        entityId: "contact-1",
      }),
    ).toMatchObject({ ok: false, error: { message: "invalid_project_entity_type" } });
    for (const entityType of ["memory", "workspace"]) {
      expect(
        await call("project.link", {
          projectId: DEFAULT_PROJECT_ID,
          entityType,
          entityId: `${entityType}-1`,
        }),
      ).toMatchObject({
        ok: false,
        error: { message: "context_connections_required_for_project_resource" },
      });
      expect(
        await call("project.unlink", {
          projectId: DEFAULT_PROJECT_ID,
          entityType,
          entityId: `${entityType}-1`,
        }),
      ).toMatchObject({
        ok: false,
        error: { message: "context_connections_required_for_project_resource" },
      });
      expect(
        await call("project.entity.created", {
          projectId: DEFAULT_PROJECT_ID,
          entityType,
          entityId: `${entityType}-1`,
        }),
      ).toMatchObject({
        ok: false,
        error: { message: "context_connections_required_for_project_resource" },
      });
      expect(
        await call("project.entities.reconcile", {
          entityType,
          entityIds: [`${entityType}-1`],
        }),
      ).toMatchObject({
        ok: false,
        error: { message: "context_connections_required_for_project_resource" },
      });
    }
    expect(await call("project.delete", { projectId: DEFAULT_PROJECT_ID })).toMatchObject({
      ok: false,
      error: { message: "cannot_delete_default_project" },
    });
    expect(
      await call("project.update", {
        projectId: DEFAULT_PROJECT_ID,
        name: "Renamed",
      }),
    ).toMatchObject({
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
    expect(
      await call("project.membership.get", {
        entityType: "job",
        entityId: "job-1",
      }),
    ).toMatchObject({
      ok: true,
      payload: { projectIds: [twoId] },
    });

    setSystemAgentIds(["coordinator"]);
    expect(
      await call("project.link", {
        projectId: oneId,
        entityType: "agent",
        entityId: "coordinator",
      }),
    ).toMatchObject({ ok: false, error: { message: "project_entity_membership_immutable" } });
    expect(
      await call("project.unlink", {
        projectId: DEFAULT_PROJECT_ID,
        entityType: "agent",
        entityId: "passthrough",
      }),
    ).toMatchObject({ ok: false, error: { message: "project_entity_membership_immutable" } });
  });

  it("syncs explicit project.pin.set acts to apps.rail without pulling in pre-ribbon pins or new projects", async () => {
    const pre = await call("project.create", { name: "Pre Ribbon" });
    const preId = (pre.payload as { project: { id: string } }).project.id;
    // Simulates a pin stored before the ribbon existed (no apps.rail row).
    setProjectPinned(preId, true);

    const fresh = await call("project.create", { name: "Newly Made" });
    const freshId = (fresh.payload as { project: { id: string } }).project.id;
    const rail = createAppsRail();
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
    expect(rail.full().map((e) => e.ref)).toEqual(["chats", "inbox", "dashboard", "manage", "all"]);

    // Unpinning a pre-ribbon pin on a new ribbon keeps apps.rail absent.
    expect(await call("project.pin.set", { projectId: preId, pinned: false })).toMatchObject({ ok: true });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();

    // Explicitly pinning freshId puts only freshId on the ribbon and emits apps.changed.
    setProjectPinned(preId, true);
    let appsEvents = 0;
    const off = onAppsChanged(() => {
      appsEvents += 1;
    });
    try {
      expect(await call("project.pin.set", { projectId: freshId, pinned: true })).toMatchObject({ ok: true });
      expect(appsEvents).toBe(1);
      expect(rail.full().map((e) => e.ref)).toEqual(["chats", "inbox", "dashboard", "manage", "all", freshId]);
      expect(rail.full().map((e) => e.ref)).not.toContain(preId);

      // Explicitly unpinning removes it from the ribbon too.
      expect(await call("project.pin.set", { projectId: freshId, pinned: false })).toMatchObject({ ok: true });
      expect(appsEvents).toBe(2);
      expect(rail.full().map((e) => e.ref)).toEqual(["chats", "inbox", "dashboard", "manage", "all"]);

      // An unreadable apps.rail row refuses and rolls back is_pinned instead of diverging or overwriting apps.rail.
      updateUiPref(APP_RAIL_PREFS_KEY, () => "broken");
      expect(await call("project.pin.set", { projectId: freshId, pinned: true })).toMatchObject({ ok: false });
      expect(listPinnedProjectIds()).not.toContain(freshId);
      expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBe("broken");

      // A failing second write (ui_preferences) inside the shared transaction rolls back is_pinned too.
      updateUiPref(APP_RAIL_PREFS_KEY, () => null);
      const db = getPlayerOneDb();
      db.exec(`
        CREATE TRIGGER fail_pin_rail BEFORE INSERT ON ui_preferences
        WHEN NEW.key = '${APP_RAIL_PREFS_KEY}'
        BEGIN SELECT RAISE(ABORT, 'rail_tx_boom'); END;
      `);
      try {
        expect(await call("project.pin.set", { projectId: freshId, pinned: true })).toMatchObject({ ok: false });
        expect(listPinnedProjectIds()).not.toContain(freshId);
        expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
      } finally {
        db.exec("DROP TRIGGER IF EXISTS fail_pin_rail");
      }
    } finally {
      off();
    }
  });
});
