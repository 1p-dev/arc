import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A chat in the Trash is not part of its parent's live tree (roll 53).
 *
 * A coding harness under an arc's main chat was moved to the Trash on its own.
 * It kept its store link (`spawnedBy`) and its catalogue lineage, so both trees
 * still held it: the sidebar listed it under the arc on a fresh page, and the
 * later move of the arc's tree was refused with `items[] must name every chat
 * in the linked tree … Add to items[]: <the trashed harness>`.
 *
 * Real here: the session store, the chat catalogue and Trash (each in a temp
 * state directory), the session-group walk, the team read behind the sidebar
 * and the `trash.*` handlers. Doubled: only the event publisher and the title
 * cache refresh.
 */

vi.mock("../../infra/domain-events/publishers.js", () => ({
  emitSessionIndexUpdated: vi.fn(),
}));
vi.mock("../../sessions/session-title-authority.js", () => ({
  refreshAuthoritativeSessionTitleCache: vi.fn(),
}));

import { sessionIndexTeamKeys } from "../../chat-catalog/session-index.js";
import { readSessionTeam, readSessionTeamTree } from "../../chat-catalog/session-team.js";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import { clearConfigCache } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { CURRENT_PLAYER_ONE_SESSION_VERSION } from "../../config/sessions/types.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { ensureAppendableSession } from "../../sessions/chat-append-session.js";
import { getTrashItem } from "../../trash/store.js";
import { loadSessionGroup } from "../session-utils.js";
import { trashHandlers } from "./trash.js";

const ARC = "agent:main:aa:arc-main-roll53";
const HARNESS_ONE = "agent:claude:acp:2f26d4fd-0000-4000-8000-000000000053";
const HARNESS_TWO = "agent:claude:acp:182463cc-0000-4000-8000-000000000053";

let tempRoot = "";
let previousStateDir: string | undefined;
const sessionIds = new Map<string, string>();

beforeEach(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-child-trashed-alone-"));
  const stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  setOrchestrationDbPathForTests(path.join(stateDir, "orchestration.db"));
  clearConfigCache();
  sessionIds.clear();
  await seedChat(ARC);
  await seedChat(HARNESS_ONE, ARC);
  await seedChat(HARNESS_TWO, ARC);
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/** A chat with a transcript on disk, its store entry and its catalogue row, under `parentKey` when given. */
async function seedChat(sessionKey: string, parentKey?: string): Promise<void> {
  if (parentKey) {
    const agentId = sessionKey.split(":")[1] ?? "main";
    await SessionStore.upsert(resolveStorePath(undefined, { agentId }), sessionKey, {
      sessionId: randomUUID(),
      // Without the version the transcript is created with no header, and the
      // Trash proof cannot link a header-less file to its generation.
      playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
      updatedAt: Date.now(),
      spawnedBy: parentKey,
      rootSessionKey: parentKey,
    } as SessionEntry);
  }
  const { sessionId, agentId } = await ensureAppendableSession(sessionKey);
  sessionIds.set(sessionKey, sessionId);
  const stamp = new Date().toISOString();
  getChatCatalogDb()
    .prepare(
      `INSERT OR REPLACE INTO session_index
         (sessionKey, sessionId, agentId, projectId, title, leadKey, rootKey, depth, messageCount,
          lastTextAt, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 2, ?, ?, ?)`,
    )
    .run(
      sessionKey,
      sessionId,
      agentId,
      DEFAULT_PROJECT_ID,
      sessionKey,
      parentKey ?? null,
      parentKey ?? sessionKey,
      parentKey ? 1 : 0,
      stamp,
      stamp,
      stamp,
    );
}

function sid(sessionKey: string): string {
  const sessionId = sessionIds.get(sessionKey);
  if (!sessionId) {
    throw new Error(`no session id seeded for ${sessionKey}`);
  }
  return sessionId;
}

async function invokeTrash(method: string, params: Record<string, unknown>) {
  let response: { ok: boolean; payload?: Record<string, unknown> } | undefined;
  await trashHandlers[method]({
    params,
    respond(ok: boolean, payload?: Record<string, unknown>) {
      response = { ok, payload };
    },
  } as never);
  if (!response) {
    throw new Error(`${method} did not respond`);
  }
  return response;
}

/** What the sidebar's Delete sends for one helper: the helper, with the parent the tree holds. */
async function trashHarnessOneAlone(): Promise<void> {
  const moved = await invokeTrash("trash.move", {
    type: "chat",
    key: HARNESS_ONE,
    items: [{ key: HARNESS_ONE, sessionId: sid(HARNESS_ONE), parentKey: ARC, parentRelation: "spawnedBy" }],
  });
  expect(moved).toMatchObject({ ok: true, payload: { moved: true } });
}

function groupKeys(sessionKey: string): string[] {
  return (loadSessionGroup(sessionKey)?.members ?? []).map((member) => member.key).toSorted();
}

function sidebarHelperKeys(sessionKey: string): string[] {
  return readSessionTeam({ sessionKey, minHelpers: 10 })
    .helpers.active.map((row) => row.key)
    .toSorted();
}

describe("a child trashed on its own leaves its parent's live tree (roll 53)", () => {
  it("is neither in the parent's group nor listed under it, and the parent's tree moves without naming it", async () => {
    expect(groupKeys(ARC)).toEqual([ARC, HARNESS_ONE, HARNESS_TWO].toSorted());
    await trashHarnessOneAlone();
    const firstRecord = getTrashItem("chat", HARNESS_ONE);
    expect(firstRecord).toMatchObject({ entityKey: HARNESS_ONE, parentKey: ARC });

    // The tree the trash check, session_group.get and the UI's Delete read.
    expect(groupKeys(ARC)).toEqual([ARC, HARNESS_TWO].toSorted());
    expect(loadSessionGroup(ARC)?.members.find((member) => member.key === ARC)?.childKeys).toEqual([HARNESS_TWO]);
    // The trashed chat still answers its own group, so restore and purge can read it.
    expect(loadSessionGroup(HARNESS_ONE)?.members.map((member) => member.key)).toContain(HARNESS_ONE);
    // A check that asks what still exists under the arc sees it.
    expect(
      loadSessionGroup(ARC, { includeTrashed: true })
        ?.members.map((member) => member.key)
        .toSorted(),
    ).toEqual([ARC, HARNESS_ONE, HARNESS_TWO].toSorted());

    // The sidebar's team rows, the tree modal and a team's project move.
    expect(sidebarHelperKeys(ARC)).toEqual([HARNESS_TWO]);
    expect(readSessionTeam({ sessionKey: ARC }).totalHelpers).toBe(1);
    expect(
      readSessionTeamTree({ sessionKey: ARC })
        .rows.map((row) => row.key)
        .toSorted(),
    ).toEqual([ARC, HARNESS_TWO].toSorted());
    expect(sessionIndexTeamKeys([ARC]).toSorted()).toEqual([ARC, HARNESS_TWO].toSorted());

    // The cleanup's move of the arc: the main chat and harness two only.
    const moved = await invokeTrash("trash.move", {
      type: "chat",
      key: ARC,
      sessionId: sid(ARC),
      items: [{ key: HARNESS_TWO, sessionId: sid(HARNESS_TWO) }],
    });
    expect(JSON.stringify(moved)).not.toContain("trash_chat_tree_incomplete");
    expect(moved).toMatchObject({ ok: true, payload: { moved: true } });
    expect(getTrashItem("chat", ARC)).toMatchObject({ entityKey: ARC });
    expect(getTrashItem("chat", HARNESS_TWO)).toMatchObject({ entityKey: HARNESS_TWO, parentKey: ARC });
    // The record harness one already had is left as it was.
    expect(getTrashItem("chat", HARNESS_ONE)?.deletedAt).toBe(firstRecord?.deletedAt);
  });

  it("still takes the move when the caller names the trashed child as well", async () => {
    await trashHarnessOneAlone();
    const moved = await invokeTrash("trash.move", {
      type: "chat",
      key: ARC,
      sessionId: sid(ARC),
      items: [
        { key: HARNESS_TWO, sessionId: sid(HARNESS_TWO) },
        { key: HARNESS_ONE, sessionId: sid(HARNESS_ONE) },
      ],
    });
    expect(moved).toMatchObject({ ok: true, payload: { moved: true } });
    expect(getTrashItem("chat", ARC)).toMatchObject({ entityKey: ARC });
    expect(getTrashItem("chat", HARNESS_TWO)).toMatchObject({ entityKey: HARNESS_TWO });
  });

  it("comes back under its live parent when restored", async () => {
    await trashHarnessOneAlone();
    expect(sidebarHelperKeys(ARC)).toEqual([HARNESS_TWO]);

    const restored = await invokeTrash("trash.restore", { type: "chat", key: HARNESS_ONE });
    expect(restored).toMatchObject({ ok: true, payload: { restored: true, sessionKeys: [HARNESS_ONE] } });
    expect(getTrashItem("chat", HARNESS_ONE)).toBeNull();

    expect(groupKeys(ARC)).toEqual([ARC, HARNESS_ONE, HARNESS_TWO].toSorted());
    expect(sidebarHelperKeys(ARC)).toEqual([HARNESS_ONE, HARNESS_TWO].toSorted());
    expect(sessionIndexTeamKeys([ARC]).toSorted()).toEqual([ARC, HARNESS_ONE, HARNESS_TWO].toSorted());
  });
});
