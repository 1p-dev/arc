import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createManualFoldSource, upsertFoldSource } from "../context-sources/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { createProject } from "../projects/store.js";
import { claimedFoldProjects, foldProjectClaim } from "./index-claims.js";
import { saveConnectedMemorySpace } from "./store.js";

/**
 * Who else holds a Fold project (private-repo memory-space-providers
 * section 10): a Workspace or another Space bound to it, a Fold source somebody
 * added or a project searches, or a connected memory whose space it is. The
 * catalogue row discovery wrote, alone, is the instance's own record of the
 * project and no claim. Over the real stores.
 */

const ENDPOINT = "https://fold.example";
const PROJECT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "index-claims-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

function discovered(id = PROJECT): string {
  upsertFoldSource({
    id: "fold:team-notes",
    name: "team-notes",
    config: { slug: "team-notes", projectId: id, rootPath: "/srv/team-notes", url: ENDPOINT, tokenVar: "FOLD_TOKEN" },
  });
  return "fold:team-notes";
}

function space(slug: string, projectId: string): void {
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (slug, workspace_path, system_root, access_json, fold_project, fold_project_id, created_at, updated_at)
       VALUES (?, ?, ?, '{"audience":"internal","owners":[],"agents":{}}', ?, ?, ?, ?)`,
    )
    .run(slug, scratch, path.join(scratch, slug), slug, projectId, now, now);
}

describe("a claim on a Fold project", () => {
  it("is nothing for a project whose only row here is the one discovery wrote", () => {
    discovered();
    space("team-notes", PROJECT);
    expect(foldProjectClaim({ id: PROJECT, slug: "team-notes" }, { memorySlug: "team-notes" })).toBeNull();
    expect(claimedFoldProjects().ids.has(PROJECT)).toBe(true);
  });

  it("is another Space bound to it, never the asker's own binding", () => {
    space("team-notes", PROJECT);
    space("other-notes", PROJECT.toUpperCase());
    expect(foldProjectClaim({ id: PROJECT, slug: "team-notes" }, { memorySlug: "team-notes" })).toBe(
      "memory-system:other-notes",
    );
  });

  it("is a half-bound Space that recorded only the project's slug, in any case", () => {
    const now = new Date().toISOString();
    getOrchestrationDb()
      .prepare(
        `INSERT INTO memory_systems (slug, workspace_path, system_root, access_json, fold_project, fold_project_id, created_at, updated_at)
         VALUES ('legacy-space', ?, ?, '{"audience":"internal","owners":[],"agents":{}}', 'Shared-Slug', NULL, ?, ?)`,
      )
      .run(scratch, path.join(scratch, "legacy-space"), now, now);
    expect(foldProjectClaim({ id: PROJECT, slug: "shared-slug" }, { workspaceId: "ws-1" })).toBe(
      "memory-system:legacy-space",
    );
  });

  it("is a Fold source somebody added on it, at any endpoint and in any case", () => {
    createManualFoldSource({
      endpointUrl: "https://elsewhere.example",
      foldProjectId: PROJECT,
      name: "Plain",
      config: {},
    });
    expect(foldProjectClaim({ id: PROJECT.toUpperCase(), slug: null })).toMatch(/^fold-source:/);
  });

  it("is a discovered row a project searches as a source edge", () => {
    const project = createProject({ name: "Launches" });
    // An edge an older build wrote: the connect path takes only a source somebody added.
    getPlayerOneDb()
      .prepare("INSERT INTO project_fold_sources (project_id, source_id, priority, created_at) VALUES (?, ?, 0, 'x')")
      .run(project.id, discovered());
    expect(foldProjectClaim({ id: PROJECT, slug: null })).toBe("fold-source:fold:team-notes");
  });

  it("is a memory connected from an account whose space it is, even one waiting to be connected again", () => {
    saveConnectedMemorySpace({
      provider: "fold-community",
      spaceId: PROJECT,
      title: "Shared notes",
      account: "fold-community:gone",
      indexSource: "manual-fold:gone",
    });
    expect(foldProjectClaim({ id: PROJECT, slug: null })).toMatch(/^connected-memory:/);
    expect(claimedFoldProjects().ids.has(PROJECT)).toBe(true);
  });

  it("is a Workspace bound to it, other than the one asking", () => {
    const now = new Date().toISOString();
    getOrchestrationDb()
      .prepare(
        "INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt, foldProjectId) VALUES ('ws-1', 'ws-1', 'Bay', '', ?, 0, ?, ?, ?)",
      )
      .run(scratch, now, now, PROJECT);
    expect(foldProjectClaim({ id: PROJECT, slug: null })).toBe("workspace:Bay");
    expect(foldProjectClaim({ id: PROJECT, slug: null }, { workspaceId: "ws-1" })).toBeNull();
  });
});
