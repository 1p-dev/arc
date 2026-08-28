/**
 * The edges of the plugin-owned project-link adapter that `projects.test.ts`
 * does not reach: which entity types the Workspace/Memory-Space guard applies
 * to at all, how the reconciler normalises the ids it is handed, and the
 * malformed flow id whose separator sits at position zero.
 *
 * The guard is the reason these functions exist rather than being calls
 * straight into the gateway store, so "which types it does NOT touch" is as
 * much a part of the contract as which it does.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { closeDb, getDb, setDbPathForTests } from "openclaw/plugin-sdk/easy-orchestration-db";
import {
  DEFAULT_PROJECT_ID,
  clearProjectEntityPresenceChecks,
} from "openclaw/plugin-sdk/projects";
import {
  bulkMembership,
  createProject,
  ensureEntityLinked,
  linkEntity,
  reconcileAgentProjectLinks,
  reconcileProjectEntityIds,
  registerProjectEntityPresenceChecks,
} from "../../plugin/src/projects.js";

let directory: string;

const TIMESTAMP = "2026-08-29T10:00:00.000Z";

function insertJob(id: string): void {
  getDb()
    .prepare(
      `INSERT INTO jobs (id, title, description, status, createdAt, updatedAt, workspaces, team, runs)
       VALUES (?, ?, '', 'active', ?, ?, '[]', '{}', '[]')`,
    )
    .run(id, id, TIMESTAMP, TIMESTAMP);
}

function insertWorkspace(id: string, agentId: string | null = null): void {
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, localPath, agentId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, id, id, `/srv/${id}`, agentId, TIMESTAMP, TIMESTAMP);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "easy-entity-links-"));
  setDbPathForTests(join(directory, "orchestration.db"));
  setEasyDbPathForTests(join(directory, "easy.db"));
});

afterEach(() => {
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  clearProjectEntityPresenceChecks();
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe("the guard applies to resource types only", () => {
  it("links a job straight through, with no Workspace ownership read", () => {
    const project = createProject({ name: "Delivery" });
    insertJob("job-1");

    ensureEntityLinked("job", "job-1", [project.id]);

    expect(bulkMembership("job")).toEqual({ "job-1": [project.id] });
  });

  it("links an agent straight through", () => {
    const project = createProject({ name: "Delivery" });

    ensureEntityLinked("agent", "scout", [project.id]);

    expect(bulkMembership("agent").scout).toEqual([project.id]);
  });

  it("reconciles agents through the raw store, which never asks about ownership", () => {
    const project = createProject({ name: "Delivery" });
    linkEntity("agent", "scout", project.id);

    expect(reconcileAgentProjectLinks(["scout"])).toBe(0);
    expect(bulkMembership("agent").scout).toEqual([project.id]);
  });

  it("reconciles a non-resource type straight through", () => {
    const project = createProject({ name: "Delivery" });
    insertJob("job-1");
    linkEntity("job", "job-1", project.id);

    expect(reconcileProjectEntityIds("job", ["job-1"])).toBe(0);
    expect(bulkMembership("job")).toEqual({ "job-1": [project.id] });
  });
});

describe("reconcileProjectEntityIds normalises the ids it is given", () => {
  it("trims and de-duplicates before deciding anything", () => {
    insertWorkspace("ws-standalone");
    // The same id three ways: one eligible Workspace, reconciled once.
    expect(
      reconcileProjectEntityIds("workspace", ["ws-standalone", " ws-standalone ", "ws-standalone"]),
    ).toBe(1);
    expect(bulkMembership("workspace")).toEqual({ "ws-standalone": [DEFAULT_PROJECT_ID] });
  });

  it("drops empty ids rather than reconciling a blank entity", () => {
    insertWorkspace("ws-standalone");

    expect(reconcileProjectEntityIds("workspace", ["", "   ", "ws-standalone"])).toBe(1);
    expect(Object.keys(bulkMembership("workspace"))).toEqual(["ws-standalone"]);
  });

  it("clears the links of an ineligible Workspace and backfills the eligible one in one pass", () => {
    const project = createProject({ name: "Ownership" });
    insertWorkspace("ws-standalone");
    insertWorkspace("ws-agent", "scout");
    linkEntity("workspace", "ws-agent", project.id);

    expect(reconcileProjectEntityIds("workspace", ["ws-agent", "ws-standalone"])).toBe(2);
    expect(bulkMembership("workspace")).toEqual({ "ws-standalone": [DEFAULT_PROJECT_ID] });
  });

  it("reports nothing changed when every id is already correct", () => {
    insertWorkspace("ws-standalone");
    reconcileProjectEntityIds("workspace", ["ws-standalone"]);

    expect(reconcileProjectEntityIds("workspace", ["ws-standalone"])).toBe(0);
  });
});

describe("the flow presence check reads the Workspace half of the id", () => {
  it("refuses an id whose separator sits at the start, naming no Workspace", () => {
    const project = createProject({ name: "Automations" });
    insertWorkspace("ws-live");
    registerProjectEntityPresenceChecks();

    expect(() => linkEntity("flow", "::orphan", project.id)).toThrow(
      "project_entity_not_found:flow:::orphan",
    );
  });

  it("accepts a flow whose Workspace half is registered, whatever the name half is", () => {
    const project = createProject({ name: "Automations" });
    insertWorkspace("ws-live");
    registerProjectEntityPresenceChecks();

    linkEntity("flow", "ws-live::a::b", project.id);

    expect(bulkMembership("flow")).toEqual({ "ws-live::a::b": [project.id] });
  });

  it("is idempotent to register", () => {
    const project = createProject({ name: "Automations" });
    insertWorkspace("ws-live");
    registerProjectEntityPresenceChecks();
    registerProjectEntityPresenceChecks();

    linkEntity("flow", "ws-live::daily", project.id);

    expect(bulkMembership("flow")).toEqual({ "ws-live::daily": [project.id] });
  });
});
