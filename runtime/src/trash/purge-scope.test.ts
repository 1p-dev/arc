import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { createProject } from "../projects/store.js";
import { readTrashPurgeSet, trashProjectName } from "./purge-scope.js";
import { deleteTrashItems, importTrashItems } from "./store.js";
import { CHAT_TRASH_TYPE, type TrashItemInput } from "./types.js";

/**
 * Which chats a purge deletes: the union of its roots' subtrees, read the same way at the ask and at the Allow, with
 * a digest that changes whenever the set does, the same count of other chats included.
 */

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-trash-purge-scope-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function chat(entityKey: string, projectId: string, parentKey: string | null = null): TrashItemInput {
  return {
    entityType: CHAT_TRASH_TYPE,
    entityKey,
    parentKey,
    parentRelation: parentKey ? "parentSessionKey" : null,
    projectId,
    title: `Title ${entityKey}`,
    deletedAt: "2026-11-18T10:00:00.000Z",
    snapshot: {
      version: 1,
      capturedAt: "2026-11-18T10:00:00.000Z",
      sessionKey: entityKey,
      agentId: "main",
      currentSessionId: `${entityKey}-generation`,
      parent: parentKey ? { key: parentKey, relation: "parentSessionKey" } : null,
      generationIds: [`${entityKey}-generation`],
      generations: [],
      lineageStatus: "complete",
      missing: [],
      probeErrors: [],
      issues: [],
    },
  };
}

const ROOT = "agent:main:root";
const CHILD = "agent:main:child";
const LOOSE = "agent:main:loose";
const CRON = "agent:main:cron:nightly:run:1";

function seed() {
  importTrashItems([
    chat(ROOT, "project-a"),
    // A linked child filed under another project still goes with its parent.
    chat(CHILD, "project-b", ROOT),
    chat(LOOSE, "project-a"),
    chat(CRON, "project-a"),
  ]);
}

describe("the chats a Trash purge deletes", () => {
  it("empties a project as the page lists it, each root with its subtree, hidden runs only when asked", () => {
    seed();
    const visible = readTrashPurgeSet({ scope: "project", projectId: "project-a" });
    expect(visible.roots.toSorted()).toEqual([LOOSE, ROOT]);
    expect(visible.keys).toEqual([CHILD, LOOSE, ROOT]);
    expect(visible.count).toBe(3);

    const all = readTrashPurgeSet({ scope: "project", projectId: "project-a", includeHidden: true });
    expect(all.keys).toEqual([CHILD, CRON, LOOSE, ROOT]);
    expect(all.digest).not.toBe(visible.digest);

    // Seen from the child's own project, the child is a root of its own and takes nothing else.
    expect(readTrashPurgeSet({ scope: "project", projectId: "project-b" }).keys).toEqual([CHILD]);
    expect(readTrashPurgeSet({ scope: "all" }).count).toBe(3);
  });

  it("takes a chosen chat's subtree, folds a chosen child into its chosen parent, and names keys not in the Trash", () => {
    seed();
    expect(readTrashPurgeSet({ scope: "selection", keys: [CHILD] }).keys).toEqual([CHILD]);
    const both = readTrashPurgeSet({ scope: "selection", keys: [CHILD, ROOT] });
    expect(both.roots).toEqual([ROOT]);
    expect(both.keys).toEqual([CHILD, ROOT]);

    const stray = readTrashPurgeSet({ scope: "selection", keys: [LOOSE, "agent:main:live-chat"] });
    expect(stray.missing).toEqual(["agent:main:live-chat"]);
    expect(stray.keys).toEqual([LOOSE]);
  });

  it("gives another digest when the set changes, the same count of other chats included", () => {
    seed();
    const before = readTrashPurgeSet({ scope: "project", projectId: "project-a" });
    deleteTrashItems(CHAT_TRASH_TYPE, [LOOSE]);
    importTrashItems([chat("agent:main:newcomer", "project-a")]);
    const after = readTrashPurgeSet({ scope: "project", projectId: "project-a" });
    expect(after.count).toBe(before.count);
    expect(after.digest).not.toBe(before.digest);
    expect(readTrashPurgeSet({ scope: "project", projectId: "project-a" }).digest).toBe(after.digest);
  });

  it("names a project as the pages do, and by its id once the project itself is gone", () => {
    const project = createProject({ name: "Scratch" });
    expect(trashProjectName(project.id)).toBe("Scratch");
    expect(trashProjectName("project-long-gone")).toBe("project-long-gone");
  });
});
