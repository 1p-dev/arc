import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A restore writes its Project membership through the ASYNCHRONOUS primitive.
//
// `restoreChatSession` is already `async` and does file and store work either
// side of the stamp, so there was never a reason for it to wait for a competing
// writer inside SQLite with the event loop stopped. The 193 lane converted the
// reassignment RPC and left this one; this pins the conversion, the ordering the
// function's own comment depends on, and the thing an inserted `await` is most
// likely to get wrong -- a rejected write that nobody surfaces.

const mocks = vi.hoisted(() => ({
  setProjectIdsAsync: vi.fn(async () => []),
  setProjectIdsSync: vi.fn(() => []),
  importChats: vi.fn(),
  deleteChats: vi.fn(),
  replace: vi.fn(async () => {}),
  setTitle: vi.fn(async () => {}),
  deleteIfSessionId: vi.fn(async () => {}),
  refreshLastReply: vi.fn(async () => {}),
  emitUpdated: vi.fn(),
}));

vi.mock("../chat-catalog/session-index.js", () => ({
  sessionIndexSetProjectIds: mocks.setProjectIdsSync,
  sessionIndexSetProjectIdsAsync: mocks.setProjectIdsAsync,
}));

vi.mock("../chat-catalog/store.js", () => ({
  importChats: mocks.importChats,
  deleteChats: mocks.deleteChats,
}));

vi.mock("../config/sessions/session-store.js", () => ({
  SessionStore: {
    replace: mocks.replace,
    setTitle: mocks.setTitle,
    deleteIfSessionId: mocks.deleteIfSessionId,
  },
}));

vi.mock("../infra/domain-events/publishers.js", () => ({
  emitSessionIndexUpdated: mocks.emitUpdated,
}));

vi.mock("../sidebar/last-reply-store.js", () => ({
  refreshLastReply: mocks.refreshLastReply,
}));

const { restoreChatSession } = await import("./session-restore.js");

const AGENT_ID = "main";
const SESSION_KEY = "agent:main:aa:restored";
const PROJECT_ID = "11111111-2222-4333-8444-555555555555";

let root: string;
let sourcePath: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.setProjectIdsAsync.mockImplementation(async () => []);
  root = mkdtempSync(join(tmpdir(), "session-restore-stamp-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = join(root, "state");
  sourcePath = join(root, "source.jsonl");
  writeFileSync(
    sourcePath,
    `${JSON.stringify({ type: "session", id: "00000000-0000-4000-8000-000000000001", cwd: "/w" })}\n` +
      `${JSON.stringify({ type: "message", role: "user", content: "hello" })}\n`,
    "utf8",
  );
});

afterEach(() => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  rmSync(root, { recursive: true, force: true });
});

function restore() {
  return restoreChatSession({
    agentId: AGENT_ID,
    sessionKey: SESSION_KEY,
    sessionId: "00000000-0000-4000-8000-000000000002",
    projectId: PROJECT_ID,
    sourceTranscriptPath: sourcePath,
    storePath: join(root, "sessions.json"),
    runtime: {} as never,
  });
}

describe("restoreChatSession's Project stamp", () => {
  it("writes membership through the asynchronous primitive, never the blocking one", async () => {
    await restore();

    expect(mocks.setProjectIdsAsync).toHaveBeenCalledWith([SESSION_KEY], PROJECT_ID);
    expect(mocks.setProjectIdsSync).not.toHaveBeenCalled();
  });

  it("stamps membership before the catalogue row, which is what the mirror depends on", async () => {
    await restore();

    // `importChats` mirrors whatever `session_projects` says, so a stamp that
    // landed afterwards would leave the row's mirror on Default until the next
    // reconcile. Adding an `await` is exactly the edit that could reorder this.
    expect(mocks.setProjectIdsAsync.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.importChats.mock.invocationCallOrder[0],
    );
    expect(mocks.importChats.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.refreshLastReply.mock.invocationCallOrder[0],
    );
    expect(mocks.refreshLastReply.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.emitUpdated.mock.invocationCallOrder[0],
    );
  });

  it("surfaces a refused write instead of restoring a chat with no membership", async () => {
    mocks.setProjectIdsAsync.mockRejectedValueOnce(Object.assign(new Error("database is locked"), { errcode: 5 }));

    await expect(restore()).rejects.toThrow(/database is locked/);
    // The control that the rejection actually stopped the restore rather than
    // being logged past: the catalogue row was never written.
    expect(mocks.importChats).not.toHaveBeenCalled();
    expect(mocks.refreshLastReply).not.toHaveBeenCalled();
    expect(mocks.emitUpdated).not.toHaveBeenCalled();
  });
});
