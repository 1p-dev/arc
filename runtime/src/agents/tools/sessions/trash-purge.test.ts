import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrashPurgeRequestChange } from "../../../canon/permission-requests-trash.js";
import type { LoopbackGatewayClient } from "../../../gateway/loopback/client.js";
import type { TrashItemInput } from "../../../trash/types.js";

/**
 * The trash-purge card's check and its Allow. Nothing is deleted before the operator's yes, and the yes deletes what
 * the card counted or nothing: a Trash that changed since (a stale count, another set of the same size, a scope the
 * card did not show) refuses, a forged project name never reaches a card, a chat that left the Trash meanwhile is not
 * touched, and a live chat linked under a trashed one is never taken with it.
 */

const mocks = vi.hoisted(() => ({ runDeleteOp: vi.fn(), request: vi.fn() }));

vi.mock("./trash-ops.js", () => ({ runDeleteOp: mocks.runDeleteOp }));

const { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } = await import("../../../chat-catalog/store.js");
const { createProject } = await import("../../../projects/store.js");
const { trashChatSubtreeKeys } = await import("../../../trash/chat-trash.js");
const { readTrashPurgeSet } = await import("../../../trash/purge-scope.js");
const { deleteTrashItems, getTrashItem, importTrashItems } = await import("../../../trash/store.js");
const { CHAT_TRASH_TYPE } = await import("../../../trash/types.js");
const { applyTrashPurgeRequest, checkTrashPurgeChange } = await import("./trash-purge.js");

let directory = "";
let projectId = "";
const deps = {
  withGateway: async <T>(use: (client: LoopbackGatewayClient) => Promise<T>) =>
    use({ request: mocks.request } as unknown as LoopbackGatewayClient),
};

function chat(entityKey: string, project: string, parentKey: string | null = null): TrashItemInput {
  return {
    entityType: CHAT_TRASH_TYPE,
    entityKey,
    parentKey,
    parentRelation: parentKey ? "parentSessionKey" : null,
    projectId: project,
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
const ELSEWHERE = "agent:main:elsewhere";

/** The card the trash tool would raise for this scope now. */
function cardFor(change: Omit<TrashPurgeRequestChange, "kind" | "count" | "digest">): TrashPurgeRequestChange {
  const set = readTrashPurgeSet(
    change.scope === "selection"
      ? { scope: "selection", keys: change.keys ?? [] }
      : change.scope === "project"
        ? { scope: "project", projectId: change.projectId ?? "" }
        : { scope: "all" },
  );
  return { kind: "trash-purge", ...change, count: set.count, digest: set.digest };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-trash-purge-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  projectId = createProject({ name: "Scratch" }).id;
  importTrashItems([
    chat(ROOT, projectId),
    chat(CHILD, projectId, ROOT),
    chat(LOOSE, projectId),
    chat(ELSEWHERE, "project-other"),
  ]);
  vi.clearAllMocks();
  // The permanent delete takes the root's Trash subtree, as the real one does.
  mocks.runDeleteOp.mockImplementation(async (_client: unknown, key: string) => {
    deleteTrashItems(CHAT_TRASH_TYPE, trashChatSubtreeKeys(key));
    return { canonicalKey: key, storeDeleted: true, indexDeleted: true, alreadyAbsent: false };
  });
  // No live chat linked under any of them.
  mocks.request.mockImplementation(async (_method: string, params: { key: string }) => ({
    activeKey: params.key,
    members: [{ key: params.key, childKeys: [] }],
  }));
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

const inTrash = (key: string) => getTrashItem(CHAT_TRASH_TYPE, key) !== null;

describe("a trash-purge card's Allow", () => {
  it("deletes exactly the chats the card counted, each root with its subtree, and nothing outside the scope", async () => {
    const card = cardFor({ scope: "project", projectId, projectName: "Scratch" });
    expect(card.count).toBe(3);

    const { outcomeData } = await applyTrashPurgeRequest(card, deps);

    expect(outcomeData).toEqual({ deleted: 3, failed: [], left: [] });
    const deletes = mocks.runDeleteOp.mock.calls.map((call) => `${String(call[1])} ${String(call[2])}`);
    expect(deletes.toSorted((a, b) => a.localeCompare(b))).toEqual([`${LOOSE} permanent`, `${ROOT} permanent`]);
    expect(inTrash(ELSEWHERE)).toBe(true);
  });

  it("deletes nothing when the count changed since the card was shown", async () => {
    const card = cardFor({ scope: "project", projectId, projectName: "Scratch" });
    importTrashItems([chat("agent:main:late-arrival", projectId)]);

    await expect(applyTrashPurgeRequest(card, deps)).rejects.toThrow(
      /^Nothing was deleted: the Trash changed since this was asked \(it would now delete 4 chats, not the 3 chats the card counted\)\. Ask again\.$/,
    );
    expect(mocks.runDeleteOp).not.toHaveBeenCalled();
    expect(inTrash(ROOT) && inTrash(LOOSE)).toBe(true);
  });

  it("deletes nothing when the Trash holds the same number of other chats", async () => {
    const card = cardFor({ scope: "project", projectId, projectName: "Scratch" });
    deleteTrashItems(CHAT_TRASH_TYPE, [LOOSE]);
    importTrashItems([chat("agent:main:swapped-in", projectId)]);

    await expect(applyTrashPurgeRequest(card, deps)).rejects.toThrow(/but not the ones the card counted/);
    expect(mocks.runDeleteOp).not.toHaveBeenCalled();
  });

  it("deletes nothing when the card's count belongs to a wider scope than the one it names", async () => {
    // The digest and count of everything, on a card that says one chosen chat: the reading of what it names differs.
    const everything = readTrashPurgeSet({ scope: "all" });
    const widened: TrashPurgeRequestChange = {
      kind: "trash-purge",
      scope: "selection",
      keys: [LOOSE],
      count: everything.count,
      digest: everything.digest,
    };

    expect(checkTrashPurgeChange(widened)).toMatch(/^the Trash changed while this was asked/);
    await expect(applyTrashPurgeRequest(widened, deps)).rejects.toThrow(/^Nothing was deleted/);
    expect(mocks.runDeleteOp).not.toHaveBeenCalled();
  });

  it("deletes nothing when a chosen chat is no longer in the Trash", async () => {
    const card = cardFor({ scope: "selection", keys: [LOOSE] });
    deleteTrashItems(CHAT_TRASH_TYPE, [LOOSE]);

    await expect(applyTrashPurgeRequest(card, deps)).rejects.toThrow(/agent:main:loose is no longer in the Trash/);
    expect(mocks.runDeleteOp).not.toHaveBeenCalled();
  });

  it("keeps a trashed chat with a live chat linked under it, and deletes the rest", async () => {
    const card = cardFor({ scope: "project", projectId, projectName: "Scratch" });
    mocks.request.mockImplementation(async (_method: string, params: { key: string }) =>
      params.key === ROOT
        ? {
            activeKey: ROOT,
            members: [
              { key: ROOT, childKeys: ["agent:main:restored-on-its-own"] },
              { key: "agent:main:restored-on-its-own", childKeys: [] },
            ],
          }
        : { activeKey: params.key, members: [{ key: params.key, childKeys: [] }] },
    );

    const { outcomeData } = await applyTrashPurgeRequest(card, deps);

    expect(outcomeData.deleted).toBe(1);
    expect(outcomeData.failed).toEqual([
      {
        key: ROOT,
        chats: 2,
        error: "a chat not in the Trash is linked under it (agent:main:restored-on-its-own), so its tree was kept",
      },
    ]);
    expect(mocks.runDeleteOp.mock.calls.map((call) => call[1])).toEqual([LOOSE]);
    expect(inTrash(ROOT) && inTrash(CHILD)).toBe(true);
  });

  it("keeps a tree that took a chat into the Trash after the check, and tells the delete what was counted", async () => {
    const card = cardFor({ scope: "project", projectId, projectName: "Scratch" });
    // During the first root's delete, a chat is trashed under the other root: it is in nobody's count.
    mocks.runDeleteOp.mockImplementationOnce(async (_client: unknown, key: string) => {
      deleteTrashItems(CHAT_TRASH_TYPE, trashChatSubtreeKeys(key));
      importTrashItems([chat("agent:main:trashed-late", projectId, ROOT)]);
      return { canonicalKey: key, storeDeleted: true, indexDeleted: true, alreadyAbsent: false };
    });

    const { outcomeData } = await applyTrashPurgeRequest(card, deps);

    expect(mocks.runDeleteOp.mock.calls.map((call) => call[1])).toEqual([LOOSE]);
    expect([...(mocks.runDeleteOp.mock.calls[0][3] as Set<string>)].toSorted()).toEqual([CHILD, LOOSE, ROOT]);
    expect(outcomeData.failed).toEqual([
      expect.objectContaining({ key: ROOT, chats: 3, error: expect.stringContaining("agent:main:trashed-late") }),
    ]);
    expect(inTrash(ROOT) && inTrash(CHILD) && inTrash("agent:main:trashed-late")).toBe(true);
  });

  it("leaves a chat that left the Trash between the check and its turn untouched", async () => {
    const card = cardFor({ scope: "project", projectId, projectName: "Scratch" });
    // The first delete's turn: the other root is restored meanwhile.
    mocks.runDeleteOp.mockImplementationOnce(async (_client: unknown, key: string) => {
      deleteTrashItems(CHAT_TRASH_TYPE, trashChatSubtreeKeys(key));
      deleteTrashItems(CHAT_TRASH_TYPE, [key === ROOT ? LOOSE : ROOT, CHILD]);
      return { canonicalKey: key, storeDeleted: true, indexDeleted: true, alreadyAbsent: false };
    });

    const { outcomeData } = await applyTrashPurgeRequest(card, deps);

    expect(mocks.runDeleteOp).toHaveBeenCalledTimes(1);
    expect(outcomeData.left).toHaveLength(1);
  });

  it("throws, so the card stays open, when not one chat could be deleted", async () => {
    const card = cardFor({ scope: "selection", keys: [LOOSE] });
    mocks.runDeleteOp.mockRejectedValue(new Error("permanent_delete_unverified:agent:main:loose:unverified"));

    await expect(applyTrashPurgeRequest(card, deps)).rejects.toThrow(
      /^Nothing was fully deleted: permanent_delete_unverified:agent:main:loose:unverified\. .*Delete again finishes them/,
    );
    expect(inTrash(LOOSE)).toBe(true);
  });
});

describe("a trash-purge card before it is raised", () => {
  it("passes a card that reads as the Trash holds it", () => {
    expect(checkTrashPurgeChange(cardFor({ scope: "project", projectId, projectName: "Scratch" }))).toBeNull();
    expect(checkTrashPurgeChange(cardFor({ scope: "all" }))).toBeNull();
  });

  it("refuses a card that names the project wrongly, so no agent's words decide what the card says", () => {
    const forged = cardFor({ scope: "project", projectId, projectName: "Old drafts" });
    expect(checkTrashPurgeChange(forged)).toBe(
      `the project ${projectId} is called Scratch, so the card would name it wrongly`,
    );
  });
});
