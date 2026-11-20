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
import { HOSTILE_BRANCHES } from "../memory-providers/repository-facts.test-support.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { setKnowledgeSetting } from "../projects/knowledge-settings.js";
import { createProject, setSystemAgentIds } from "../projects/store.js";
import { setGlobalMemoryAccess, setMemorySpaceProjects, setProjectMemoryAccess } from "./attach.js";
import { refreshDescriptionsFromListing } from "./describe-refresh.js";
import { claimedFoldProjects, foldProjectClaim } from "./index-claims.js";
import { memorySpaceEntry } from "./listing.js";
import { listConnectedMemorySpaces, listMemorySpaces } from "./registry.js";
import { readNamedOnlyMemoryIds } from "./repository-search.js";
import { resolveMemorySpaceRef } from "./resolve-ref.js";
import { admitRestoredMemorySpaceRow } from "./restore.js";
import { memorySpaceSources } from "./space-sources.js";
import { listStoredMemorySpaces, saveConnectedMemorySpace, setStoredMemorySpaceDescription } from "./store.js";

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

// Frank, 2026-11-20: searched only when named unless a project switches it to
// automatic, as a rule in search: attaching writes no setting anywhere.
describe("attaching a repository space", () => {
  function settingsOf(id: string): unknown[] {
    return getPlayerOneDb().prepare("SELECT project_id FROM project_knowledge_settings WHERE item_id = ?").all(id);
  }

  it("is searched only when named in each project it joins, with no setting written, until a project switches it", () => {
    const id = repositorySpace();
    const one = createProject({ name: "One" });
    const two = createProject({ name: "Two" });
    setProjectMemoryAccess({ projectId: one.id, memoryId: id, linkPolicy: "manage" });
    setMemorySpaceProjects({ memoryId: id, projectIds: [one.id, two.id] });
    expect(readNamedOnlyMemoryIds(one.id).has(id)).toBe(true);
    expect(readNamedOnlyMemoryIds(two.id).has(id)).toBe(true);
    expect(settingsOf(id)).toEqual([]);

    setKnowledgeSetting({ projectId: one.id, itemType: "memory", itemId: id, searchMode: "auto" });
    expect(readNamedOnlyMemoryIds(one.id).has(id)).toBe(false);
    expect(readNamedOnlyMemoryIds(two.id).has(id)).toBe(true);
  });

  it("in every project, is searched only when named in a top-level project made after the attach, and automatic where one says so", () => {
    const id = repositorySpace();
    const parent = createProject({ name: "Parent" });
    setGlobalMemoryAccess({ memoryId: id, enabled: true, linkPolicy: "use" });
    const child = createProject({ name: "Child", parentId: parent.id });
    const later = createProject({ name: "Made after the attach" });
    for (const project of [parent, child, later]) {
      expect(readNamedOnlyMemoryIds(project.id).has(id)).toBe(true);
    }
    expect(settingsOf(id)).toEqual([]);

    setKnowledgeSetting({ projectId: later.id, itemType: "memory", itemId: id, searchMode: "auto" });
    expect(readNamedOnlyMemoryIds(later.id).has(id)).toBe(false);
    expect(readNamedOnlyMemoryIds(parent.id).has(id)).toBe(true);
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
    expect(readNamedOnlyMemoryIds(project.id).has(plain)).toBe(false);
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

// The merge of the descriptions-and-refs lane with the repository lane: every
// output 2a built reads a repository space as one, and its save line comes
// from the one save answer `save_memory` reads too (`save-system.ts`).
describe("a repository space on the card, ref and save line every output reads", () => {
  function space() {
    const id = repositorySpace();
    const found = listMemorySpaces().find((entry) => entry.id === id);
    if (!found) {
      throw new Error("the repository space is not listed");
    }
    return found;
  }

  it("is listed as a repository, by its Fold Community ref, saved to by its repository's save system", () => {
    const entry = memorySpaceEntry(space());
    expect(entry).toMatchObject({
      kind: "repository",
      ref: `fold-community://fold.example.com/${PROJECT}`,
      repository: REPOSITORY,
    });
    expect(entry.description).toContain("example-org/arc");
    expect(entry.save).toContain("the example-org/arc repository's engram");
    expect(entry.save).toContain("`repository-memory`");
  });

  it("is what its fold-community ref resolves to", () => {
    const found = space();
    const spaces = listMemorySpaces();
    const resolved = resolveMemorySpaceRef(`fold-community://fold.example.com/${PROJECT.toUpperCase()}`, {
      spaces,
      sources: [],
      spaceSources: memorySpaceSources(spaces, []),
      listStep: "list the memory spaces with memory_spaces",
    });
    expect(resolved).toMatchObject({ ok: true, target: { kind: "space", space: { id: found.id } } });
  });

  it("is described again by its account's listing, its built line naming the repository", async () => {
    const found = space();
    await refreshDescriptionsFromListing(
      {
        provider: "fold-community",
        url: "https://fold.example.com",
        access: {
          url: "https://fold.example.com",
          key: async () => {
            throw new Error("no key is read");
          },
        },
      },
      [{ id: PROJECT, title: "Arc code", summary: "" }],
      {
        stored: listStoredMemorySpaces,
        mayReadGuide: () => false,
        accountUrl: () => "https://fold.example.com",
        write: setStoredMemorySpaceDescription,
        guide: undefined,
        now: () => 1,
      },
    );
    expect(listStoredMemorySpaces()[0]?.described).toMatchObject({ from: "built" });
    expect(memorySpaceEntry(listMemorySpaces().find((entry) => entry.id === found.id)!)).toMatchObject({
      title: "Arc code",
      description: expect.stringContaining("It indexes the repository example-org/arc (branch main)."),
    });
  });
});

// The adversarial review of 2026-11-20: a branch a server names reaches the
// save line, which the `repository-memory` skill pushes to. One that is not a
// branch to push to (a tag, `HEAD`, a full ref) reads as unsaid wherever the
// facts enter: a backup restore, and a row an earlier build stored, which a
// reconnect that lists no facts keeps.
describe("a repository space's branch that is not one to push to", () => {
  const facts = (branch: string) => ({ owner: "example-org", repo: "arc", branch });

  it.each(HOSTILE_BRANCHES)("reads %s as unsaid when a restore brings it", (_case, branch) => {
    const admitted = admitRestoredMemorySpaceRow(getPlayerOneDb(), {
      id: "11111111-1111-4111-8111-111111111111",
      kind: "repository",
      provider: "fold-community",
      space_id: PROJECT,
      title: "Arc",
      repository_json: JSON.stringify(facts(branch)),
    });
    expect(admitted).toMatchObject({ kind: "repository" });
    expect(JSON.parse(String(admitted?.repository_json))).toEqual({ owner: "example-org", repo: "arc", branch: null });
  });

  it.each(HOSTILE_BRANCHES)(
    "reads %s an earlier build stored as unsaid, through a reconnect that keeps it, and the save line never names it",
    (_case, branch) => {
      const id = repositorySpace();
      getPlayerOneDb()
        .prepare("UPDATE memory_spaces SET repository_json = ? WHERE id = ?")
        .run(JSON.stringify(facts(branch)), id);
      repositorySpace(null);
      expect(getPlayerOneDb().prepare("SELECT repository_json FROM memory_spaces WHERE id = ?").get(id)).toEqual({
        repository_json: JSON.stringify(facts(branch)),
      });

      const listed = listMemorySpaces().find((entry) => entry.id === id);
      expect(listed).toMatchObject({
        kind: "repository",
        repository: { owner: "example-org", repo: "arc", branch: null },
      });
      const save = memorySpaceEntry(listed!).save;
      expect(save).not.toContain(branch);
      expect(save).toContain("the branch its Fold Community project indexes");
    },
  );
});
