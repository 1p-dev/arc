/**
 * A repository space in the one registry (Frank, 2026-11-20, rulings 1 to 3
 * for repository spaces): a Fold Community project that indexes a git
 * repository, recorded as kind `repository` with its facts, attached like any
 * space connected from an account, never slept by Engram, its Fold project
 * adopted and never deleted from here, carried by a full backup and admitted
 * on restore only with facts that read. Over the real stores.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MEMORY_SPACES_CARRIED } from "../backup/census.js";
import { createMemorySpaceProvider } from "../knowledge/memory-space-provider.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { readNamedOnlyItemIds } from "../projects/knowledge-inheritance.js";
import { createProject, setSystemAgentIds } from "../projects/store.js";
import { setGlobalMemoryAccess, setMemorySpaceProjects, setProjectMemoryAccess } from "./attach.js";
import { claimedFoldProjects, foldProjectClaim } from "./index-claims.js";
import { listConnectedMemorySpaces, listMemorySpaces } from "./registry.js";
import { admitRestoredMemorySpaceRow } from "./restore.js";
import { listStoredMemorySpaces, saveConnectedMemorySpace } from "./store.js";

const PROJECT = "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f";
const REPOSITORY = { owner: "example-org", repo: "arc", branch: "main" };
let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "repository-space-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

function communityAccount(): void {
  getPlayerOneDb()
    .prepare(
      `INSERT OR IGNORE INTO memory_accounts (id, provider, name, url, place, confirmed_at, created_at, updated_at)
       VALUES ('fold-community:1', 'fold-community', 'Our Fold', 'https://fold.example.com', 'automatic', 1, 1, 1)`,
    )
    .run();
}

function repositorySpace(repository: typeof REPOSITORY | null = REPOSITORY): string {
  communityAccount();
  return saveConnectedMemorySpace({
    provider: "fold-community",
    spaceId: PROJECT,
    title: "Arc",
    account: "fold-community:1",
    indexSource: "manual-fold:arc",
    ...(repository ? { repository } : {}),
  }).id;
}

function refusalCode(run: () => void): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "no code";
  }
}

function instanceSpace(slug: string): void {
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (slug, workspace_path, system_root, access_json, created_at, updated_at, space_kind)
       VALUES (?, ?, ?, '{"audience":"internal","owners":[],"agents":{}}', ?, ?, 'shared')`,
    )
    .run(slug, path.join(scratch, slug), path.join(scratch, slug, "memory"), now, now);
}

describe("a repository space in the registry", () => {
  it("is recorded as kind repository with its facts, and listed among the spaces connected from an account", () => {
    const id = repositorySpace();
    expect(listStoredMemorySpaces()).toEqual([
      expect.objectContaining({ id, kind: "repository", repository: REPOSITORY, indexMade: null }),
    ]);
    expect(listConnectedMemorySpaces()).toEqual([
      expect.objectContaining({ id, kind: "repository", repository: REPOSITORY, indexSource: "manual-fold:arc" }),
    ]);
  });

  it("stays a repository space when it is connected again without its facts, and a plain one becomes one when they are read", () => {
    const plain = repositorySpace(null);
    expect(listStoredMemorySpaces()[0]).toMatchObject({ id: plain, kind: "connected" });
    repositorySpace();
    expect(listStoredMemorySpaces()[0]).toMatchObject({ id: plain, kind: "repository", repository: REPOSITORY });
    repositorySpace(null);
    expect(listStoredMemorySpaces()[0]).toMatchObject({ id: plain, kind: "repository", repository: REPOSITORY });
  });

  it("is never given to Engram, whose list is the instance's own spaces", async () => {
    instanceSpace("team-notes");
    repositorySpace();
    const engram = await createMemorySpaceProvider().listSpaces();
    expect(engram.map((space) => space.slug)).toEqual(["team-notes"]);
    expect(listMemorySpaces().map((space) => space.kind)).toEqual(["instance", "repository"]);
  });
});

describe("a repository space's Fold project", () => {
  it("is adopted: a claim on it stops every delete, and nothing records it as made here", () => {
    repositorySpace();
    const id = listStoredMemorySpaces()[0]?.id;
    expect(foldProjectClaim({ id: PROJECT.toUpperCase(), slug: null })).toBe(`connected-memory:${id}`);
    expect(claimedFoldProjects().ids.has(PROJECT)).toBe(true);
    expect(listStoredMemorySpaces()[0]?.indexMade).toBeNull();
  });
});

describe("attaching a repository space", () => {
  it("searches it only when named in each project a link makes new, and leaves an existing link's setting alone", () => {
    const id = repositorySpace();
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    setProjectMemoryAccess({ projectId: one.id, memoryId: id, linkPolicy: "manage" });
    expect(readNamedOnlyItemIds(one.id, "memory").has(id)).toBe(true);

    // The operator switched One to automatic; adding Two does not set it back.
    getPlayerOneDb().prepare("DELETE FROM project_knowledge_settings WHERE project_id = ?").run(one.id);
    setMemorySpaceProjects({ memoryId: id, projectIds: [one.id, two.id] });
    expect(readNamedOnlyItemIds(one.id, "memory").has(id)).toBe(false);
    expect(readNamedOnlyItemIds(two.id, "memory").has(id)).toBe(true);
  });

  it("in every project, is named on every project at the top of the tree, which the projects below follow", () => {
    const id = repositorySpace();
    const parent = createProject({ name: "Parent" });
    const child = createProject({ name: "Child", parentId: parent.id });
    setGlobalMemoryAccess({ memoryId: id, enabled: true, linkPolicy: "use" });
    expect(readNamedOnlyItemIds(parent.id, "memory").has(id)).toBe(true);
    expect(readNamedOnlyItemIds(child.id, "memory").has(id)).toBe(true);
    const stored = getPlayerOneDb()
      .prepare("SELECT project_id FROM project_knowledge_settings WHERE item_id = ?")
      .all(id) as Array<{ project_id: string }>;
    expect(stored.map((row) => row.project_id)).not.toContain(child.id);
  });

  it("takes manage, where a plain Fold Community project from the same account is capped at use", () => {
    const id = repositorySpace();
    const project = createProject({ name: "Launches" });
    expect(() => setProjectMemoryAccess({ projectId: project.id, memoryId: id, linkPolicy: "manage" })).not.toThrow();

    const plain = saveConnectedMemorySpace({
      provider: "fold-community",
      spaceId: "0b9c6a51-1f0e-4f0a-9d7e-2c1f9e8b7a6d",
      title: "Notes",
      account: "fold-community:1",
      indexSource: "manual-fold:notes",
    }).id;
    expect(
      refusalCode(() => setProjectMemoryAccess({ projectId: project.id, memoryId: plain, linkPolicy: "manage" })),
    ).toBe("memory_takes_no_saves");
    expect(readNamedOnlyItemIds(project.id, "memory").has(plain)).toBe(false);
  });
});

describe("a repository space in a full backup", () => {
  it("is carried with the spaces connected from an account", () => {
    const id = repositorySpace();
    const rows = getPlayerOneDb().prepare(`SELECT id, kind FROM memory_spaces WHERE ${MEMORY_SPACES_CARRIED}`).all();
    expect(rows).toEqual([{ id, kind: "repository" }]);
  });

  it("is admitted on restore with its facts read again, never with an index made here", () => {
    const admitted = admitRestoredMemorySpaceRow(getPlayerOneDb(), {
      id: "11111111-1111-4111-8111-111111111111",
      kind: "repository",
      provider: "fold-community",
      space_id: PROJECT,
      title: "Arc",
      repository_json: JSON.stringify(REPOSITORY),
      index_made: PROJECT,
    });
    expect(admitted).toMatchObject({
      kind: "repository",
      repository_json: JSON.stringify(REPOSITORY),
      index_made: null,
    });
  });

  it.each([
    ["facts that do not read", JSON.stringify({ owner: "org\nrun this", repo: "arc" })],
    ["no facts", null],
    ["facts that are not JSON", "{owner"],
    ["facts past their length", JSON.stringify({ owner: "org", repo: "arc", branch: "b".repeat(4000) })],
  ])("is left out of a restore with %s, never taken as a plain connected one", (_case, repositoryJson) => {
    const admitted = admitRestoredMemorySpaceRow(getPlayerOneDb(), {
      id: "11111111-1111-4111-8111-111111111111",
      kind: "repository",
      provider: "fold-community",
      space_id: PROJECT,
      title: "Arc",
      repository_json: repositoryJson,
    });
    expect(admitted).toBeNull();
  });
});
