import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { readJournalBranch } from "./branch.js";

/**
 * The journal's branch scope reads arc's one subtree reader, through the chat
 * catalogue, as session-subtree.test.ts seeds it: every level below the
 * reader, and nothing beside or above it.
 */

vi.mock("../config/sessions/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions/store.js")>();
  return { ...actual, getManySessionEntries: () => new Map() };
});

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:manager";
const WORKER = "agent:main:subagent:worker";
const HELPER = "agent:main:subagent:helper";
const SIBLING = "agent:main:subagent:sibling";
const OTHER = "agent:main:dashboard:other";
const OTHER_CHILD = "agent:main:subagent:other-child";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-journal-branch-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  const stamp = "2026-11-10T00:00:00.000Z";
  const insert = getChatCatalogDb().prepare(
    `INSERT INTO session_index
       (sessionKey, sessionId, agentId, title, leadKey, rootKey, depth, messageCount,
        lastTextAt, createdAt, updatedAt, deletedAt)
     VALUES (?, ?, 'main', ?, ?, ?, ?, 1, ?, ?, ?, NULL)`,
  );
  for (const [key, lead, root, depth] of [
    [MAIN, null, MAIN, 0],
    [MANAGER, MAIN, MAIN, 1],
    [SIBLING, MAIN, MAIN, 1],
    [WORKER, MANAGER, MAIN, 2],
    [HELPER, WORKER, MAIN, 3],
    [OTHER, null, OTHER, 0],
    [OTHER_CHILD, OTHER, OTHER, 1],
  ] as const) {
    insert.run(key, `sid-${key}`, `title ${key}`, lead, root, depth, stamp, stamp, stamp);
  }
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("a journal reader's branch", () => {
  it("is the reader and every level below it, and nothing beside or above it", () => {
    const branch = readJournalBranch(MANAGER);
    expect(branch.truncated).toBe(false);
    expect(branch.sessionKeys.toSorted()).toEqual([HELPER, MANAGER, WORKER].toSorted());
  });

  it("of a worker with nothing below it is the worker alone", () => {
    expect(readJournalBranch(HELPER)).toEqual({ sessionKeys: [HELPER], truncated: false });
  });

  it("of the root is its whole tree and no other", () => {
    expect(readJournalBranch(MAIN).sessionKeys.toSorted()).toEqual([HELPER, MAIN, MANAGER, SIBLING, WORKER].toSorted());
  });
});
