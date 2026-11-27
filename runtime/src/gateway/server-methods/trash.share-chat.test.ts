import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sessionStoreMocks = vi.hoisted(() => ({
  get: vi.fn<(storePath: string, sessionKey: string) => unknown>(() => undefined),
}));
const eventMocks = vi.hoisted(() => ({
  emitSessionIndexUpdated: vi.fn(),
}));
vi.mock("../../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => ({}),
}));
vi.mock("../../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveStorePath: (_store: string | undefined, options: { agentId: string }) =>
    `/test-state/agents/${options.agentId}/sessions/sessions.json`,
  SessionStore: {
    get: (storePath: string, sessionKey: string) => sessionStoreMocks.get(storePath, sessionKey),
  },
}));
vi.mock("../../infra/domain-events/publishers.js", () => ({
  emitSessionIndexUpdated: eventMocks.emitSessionIndexUpdated,
}));
vi.mock("../../sessions/session-title-authority.js", () => ({
  refreshAuthoritativeSessionTitleCache: vi.fn(),
}));
vi.mock("../session-utils.js", () => ({
  loadSessionGroup: (sessionKey: string) => ({
    rootKey: sessionKey,
    activeKey: sessionKey,
    members: [
      {
        key: sessionKey,
        sessionId: sessionKey === SHARE_CHAT_KEY ? "sid-share" : "sid-other",
        agentId: "main",
        childKeys: [],
        role: "root" as const,
        depth: 0,
      },
    ],
  }),
}));

import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { setShareWakeDue, shareWakeDueFor } from "../../sharing/files/budget-store.js";
import { setShareFilesDepsForTests } from "../../sharing/files/deps.js";
import { readShareAlways, setShareAlwaysRow, SHARE_WAKE_ANYONE } from "../../sharing/files/wake-cards.js";
import { deliverShareSystemWake } from "../../sharing/files/wake-delivery.js";
import { ownerShareRow } from "../../sharing/sharing.test-helpers.js";
import { getShareByLocalId, insertShare } from "../../sharing/store.js";
import { setTrashProofCaptureForTests } from "../../trash/chat-trash.js";
import { trashHandlers } from "./trash.js";

const SHARE_CHAT_KEY = "agent:main:aa:11111111-1111-2222-3333-444444444444";
const OTHER_CHAT_KEY = "agent:main:aa:22222222-1111-2222-3333-444444444444";

function presentProof(params: { sessionKey: string; agentId: string; currentSessionId: string }) {
  return {
    version: 1 as const,
    capturedAt: "2026-11-27T00:00:00.000Z",
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    currentSessionId: params.currentSessionId,
    parent: null,
    generationIds: [params.currentSessionId],
    generations: [
      {
        sessionId: params.currentSessionId,
        candidatePaths: [`/test-state/agents/${params.agentId}/sessions/${params.currentSessionId}.jsonl`],
        headerTimestamp: "2026-11-27T00:00:00.000Z",
        headerTimestampMs: Date.parse("2026-11-27T00:00:00.000Z"),
        variants: [
          {
            kind: "live" as const,
            path: `/test-state/agents/${params.agentId}/sessions/${params.currentSessionId}.jsonl`,
          },
        ],
      },
    ],
    lineageStatus: "complete" as const,
    missing: [],
    probeErrors: [],
    issues: [],
  };
}

function seedCatalogueRow(sessionKey: string, sessionId: string): void {
  const timestamp = "2026-11-27T00:00:00.000Z";
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, title, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionKey, sessionId, "main", DEFAULT_PROJECT_ID, sessionKey, timestamp, timestamp);
}

async function callHandler(
  name: "trash.move" | "trash.restore",
  params: Record<string, unknown>,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let response: { ok: boolean; payload: Record<string, unknown> } | undefined;
  await trashHandlers[name]({
    params,
    respond: (ok: boolean, payload: Record<string, unknown>) => {
      response = { ok, payload };
    },
  } as never);
  if (!response) {
    throw new Error(`${name} did not respond`);
  }
  return response;
}

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-trash-share-chat-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  sessionStoreMocks.get.mockReset();
  sessionStoreMocks.get.mockImplementation((_storePath, key) => {
    if (key === SHARE_CHAT_KEY) {
      return { sessionId: "sid-share" };
    }
    if (key === OTHER_CHAT_KEY) {
      return { sessionId: "sid-other" };
    }
    return undefined;
  });
  eventMocks.emitSessionIndexUpdated.mockReset();
  getChatCatalogDb();
  getOrchestrationDb();
  setTrashProofCaptureForTests((params) => presentProof(params) as never);
  seedCatalogueRow(SHARE_CHAT_KEY, "sid-share");
  seedCatalogueRow(OTHER_CHAT_KEY, "sid-other");
});

afterEach(() => {
  setShareFilesDepsForTests(null);
  setTrashProofCaptureForTests(null);
  closeChatCatalogDbForTests();
  closeOrchestrationDb();
  setChatCatalogDbPathForTests(null);
  setOrchestrationDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("moving a share chat to Trash clears Always and pauses wakes at once (finding 25)", () => {
  it("clears Always and pending coalesced wakes immediately on trash.move, keeps the share live, and does not re-enable Always on restore", async () => {
    const share = ownerShareRow({ localSessionKey: SHARE_CHAT_KEY });
    const otherShare = ownerShareRow({ localSessionKey: OTHER_CHAT_KEY });
    await insertShare(share);
    await insertShare(otherShare);

    const now = 1_700_000_000_000;
    await setShareAlwaysRow({
      sessionKey: SHARE_CHAT_KEY,
      shareLocalId: share.localId,
      senderKey: SHARE_WAKE_ANYONE,
      by: "operator",
      now,
    });
    await setShareAlwaysRow({
      sessionKey: OTHER_CHAT_KEY,
      shareLocalId: otherShare.localId,
      senderKey: SHARE_WAKE_ANYONE,
      by: "operator",
      now,
    });
    await setShareWakeDue(SHARE_CHAT_KEY, now + 60_000, now);
    await setShareWakeDue(OTHER_CHAT_KEY, now + 60_000, now);

    const deliverSystemTurn = vi.fn(async () => ({ deliveryId: "d1", status: "queued" as const }));
    setShareFilesDepsForTests({ deliverSystemTurn });

    const moved = await callHandler("trash.move", {
      type: "chat",
      key: SHARE_CHAT_KEY,
      sessionId: "sid-share",
    });
    expect(moved.ok).toBe(true);
    expect(moved.payload.moved).toBe(true);

    // Cleared immediately on move, without waiting for a future arrival.
    expect(readShareAlways(SHARE_CHAT_KEY, share.localId, SHARE_WAKE_ANYONE)).toBe(false);
    expect(shareWakeDueFor(SHARE_CHAT_KEY)).toBeNull();
    // Share stays live while trashed (permanent delete ends it; Trash pauses it).
    expect(getShareByLocalId(share.localId)?.state).toBe("active");
    // System wakes (join wake / wake now) are paused while the chat sits in Trash.
    expect(
      await deliverShareSystemWake({
        sessionKey: SHARE_CHAT_KEY,
        reason: "joined",
        idempotencyKey: "share-wake-joined:trashed-test",
      }),
    ).toBe(false);
    expect(deliverSystemTurn).not.toHaveBeenCalled();

    // Unrelated chats keep their Always and pending wake untouched.
    expect(readShareAlways(OTHER_CHAT_KEY, otherShare.localId, SHARE_WAKE_ANYONE)).toBe(true);
    expect(shareWakeDueFor(OTHER_CHAT_KEY)).toBe(now + 60_000);

    // Restoring the chat keeps Always off (never turns it back on by itself).
    const restored = await callHandler("trash.restore", {
      type: "chat",
      key: SHARE_CHAT_KEY,
    });
    expect(restored.ok).toBe(true);
    expect(readShareAlways(SHARE_CHAT_KEY, share.localId, SHARE_WAKE_ANYONE)).toBe(false);
  });
});
