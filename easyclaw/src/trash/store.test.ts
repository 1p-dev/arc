import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../chat-catalog/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import {
  countTrashItems,
  deleteTrashItems,
  getTrashItem,
  importTrashItems,
  isChatGenerationTrashed,
  listTrashItems,
  putTrashItem,
} from "./store.js";
import { CHAT_TRASH_TYPE, type TrashItemInput } from "./types.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "easy-trash-store-"));
  setChatCatalogDbPathForTests(join(directory, "easy.db"));
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function item(
  entityKey: string,
  sessionId: string,
  overrides: Partial<TrashItemInput<"chat">> = {},
): TrashItemInput<"chat"> {
  const parentKey = overrides.parentKey ?? null;
  return {
    entityType: CHAT_TRASH_TYPE,
    entityKey,
    parentKey,
    parentRelation: parentKey ? "parentSessionKey" : null,
    projectId: DEFAULT_PROJECT_ID,
    title: `Title ${entityKey}`,
    deletedAt: "2026-07-01T12:00:00.000Z",
    snapshot: {
      version: 1,
      capturedAt: "2026-07-01T12:00:00.000Z",
      sessionKey: entityKey,
      agentId: "general",
      currentSessionId: sessionId,
      parent: parentKey ? { key: parentKey, relation: "parentSessionKey" } : null,
      generationIds: [sessionId, `${sessionId}-older`, sessionId],
      generations: [],
      lineageStatus: "complete",
      missing: [],
      probeErrors: [],
      issues: [],
    },
    ...overrides,
  };
}

describe("generic easy.db Trash store", () => {
  it("round-trips canonical chat snapshots and pages by Project and parent", () => {
    const root = item("agent:general:root", "root-generation", {
      projectId: "project-one",
      deletedAt: "2026-07-03T00:00:00.000Z",
    });
    const childA = item("agent:general:child-a", "child-a-generation", {
      parentKey: root.entityKey,
      projectId: "project-one",
      deletedAt: "2026-07-02T00:00:00.000Z",
    });
    const childB = item("agent:general:child-b", "child-b-generation", {
      parentKey: root.entityKey,
      projectId: "project-two",
      deletedAt: "2026-07-01T00:00:00.000Z",
    });

    expect(importTrashItems([childB, root, childA])).toEqual({
      processed: 3,
      created: 3,
      unchanged: 0,
    });
    expect(getTrashItem(CHAT_TRASH_TYPE, root.entityKey)).toMatchObject({
      entityKey: root.entityKey,
      snapshot: {
        generationIds: ["root-generation", "root-generation-older"],
      },
    });
    expect(
      listTrashItems({ entityType: CHAT_TRASH_TYPE, limit: 2, skip: 1 }).map(
        (entry) => entry.entityKey,
      ),
    ).toEqual([childA.entityKey, childB.entityKey]);
    expect(
      listTrashItems({ entityType: CHAT_TRASH_TYPE, projectId: "project-one" }).map(
        (entry) => entry.entityKey,
      ),
    ).toEqual([root.entityKey, childA.entityKey]);
    expect(
      listTrashItems({ entityType: CHAT_TRASH_TYPE, parentKey: root.entityKey }).map(
        (entry) => entry.entityKey,
      ),
    ).toEqual([childA.entityKey, childB.entityKey]);
    expect(countTrashItems({ entityType: CHAT_TRASH_TYPE, parentKey: null })).toBe(1);
    expect(isChatGenerationTrashed(root.entityKey, "root-generation")).toBe(true);
    expect(isChatGenerationTrashed(root.entityKey, "another-generation")).toBe(false);
  });

  it("keeps snapshots immutable and reports generation conflicts explicitly", () => {
    const original = item("agent:general:immutable", "generation-one");
    expect(putTrashItem(original)).toBe(true);
    expect(putTrashItem(original)).toBe(false);

    expect(() =>
      putTrashItem({
        ...original,
        title: "Changed title",
      }),
    ).toThrow(`trash_item_conflict:${CHAT_TRASH_TYPE}:${original.entityKey}`);
    expect(() => putTrashItem(item(original.entityKey, "generation-two"))).toThrow(
      `trash_generation_conflict:${original.entityKey}`,
    );
    expect(() =>
      getChatCatalogDb()
        .prepare("UPDATE trash_index SET snapshotJson = ? WHERE entityType = ? AND entityKey = ?")
        .run(
          JSON.stringify(item(original.entityKey, "generation-two").snapshot),
          CHAT_TRASH_TYPE,
          original.entityKey,
        ),
    ).toThrow("trash_snapshot_immutable");
    expect(getTrashItem(CHAT_TRASH_TYPE, original.entityKey)?.snapshot.currentSessionId).toBe(
      "generation-one",
    );
  });

  it("rolls back a bulk import on conflict and deletes exact generic keys", () => {
    const existing = item("agent:general:existing", "generation-one");
    putTrashItem(existing);
    const newcomer = item("agent:general:new", "generation-new");

    expect(() =>
      importTrashItems([newcomer, { ...existing, title: "Conflicting metadata" }]),
    ).toThrow(`trash_item_conflict:${CHAT_TRASH_TYPE}:${existing.entityKey}`);
    expect(getTrashItem(CHAT_TRASH_TYPE, newcomer.entityKey)).toBeNull();
    expect(deleteTrashItems(CHAT_TRASH_TYPE, [existing.entityKey, "missing"])).toBe(1);
    expect(countTrashItems({ entityType: CHAT_TRASH_TYPE })).toBe(0);
  });

  it("rejects incomplete generation and relationship snapshots", () => {
    const validGeneration = item("agent:general:bad-generation", "current");
    const missingGeneration = {
      ...validGeneration,
      snapshot: { ...validGeneration.snapshot, generationIds: ["old"] },
    };
    expect(() => putTrashItem(missingGeneration)).toThrow("trash_chat_current_generation_missing");

    const validParent = item("agent:general:bad-parent", "current", {
      parentKey: "agent:general:parent",
    });
    const badParent = {
      ...validParent,
      snapshot: {
        ...validParent.snapshot,
        parent: {
          key: "agent:general:somewhere-else",
          relation: "parentSessionKey" as const,
        },
      },
    };
    expect(() => putTrashItem(badParent)).toThrow("trash_chat_parent_key_mismatch");
  });
});
