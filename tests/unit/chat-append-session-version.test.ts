import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs/promises";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

const state = vi.hoisted(() => ({
  stateDir: "",
  meta: undefined as Record<string, unknown> | undefined,
  current: undefined as Record<string, unknown> | undefined,
}));

const mocks = vi.hoisted(() => ({
  loadSessionMeta: vi.fn(),
  resolveSessionFile: vi.fn(),
  mutate: vi.fn(),
  parseAgentIdFromKey: vi.fn(),
  createEasySessionTranscriptHeader: vi.fn(({ sessionId }: { sessionId: string }) => ({
    type: "session",
    version: 3,
    id: sessionId,
    easySessionVersion: 1,
  })),
}));

// Chunk 09 series B re-aim: the subject is a gateway module now, so every
// double names the module it imports. The one seam mock that used to cover both
// transcript-header constants becomes TWO, because the gateway module takes them
// from two modules -- left as one, both doubles would have gone inert.
vi.mock("../../easyclaw/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveEasyStateDir: () => state.stateDir,
}));
vi.mock("../../easyclaw/src/sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionMeta: mocks.loadSessionMeta,
  parseAgentIdFromKey: mocks.parseAgentIdFromKey,
  resolveSessionFile: mocks.resolveSessionFile,
}));

vi.mock("../../easyclaw/src/config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  SessionStore: { mutate: mocks.mutate },
}));

vi.mock("../../easyclaw/src/config/sessions/types.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  CURRENT_EASY_SESSION_VERSION: 1,
}));

vi.mock("../../easyclaw/src/config/sessions/transcript-header.js", () => ({
  createEasySessionTranscriptHeader: mocks.createEasySessionTranscriptHeader,
}));

// The three doubles that used to stand in for the Workspace layer and the media
// runtime are gone with the move: those belong to the attachment half, which is
// a separate module now, and this suite never reaches it.

import { ensureAppendableSession } from "../../easyclaw/src/sessions/chat-append-session.js";

beforeEach(async () => {
  state.stateDir = await nodeFs.mkdtemp(nodePath.join(nodeOs.tmpdir(), "append-version-"));
  state.meta = undefined;
  state.current = undefined;
  vi.clearAllMocks();
  mocks.loadSessionMeta.mockImplementation(async () => state.meta);
  mocks.resolveSessionFile.mockResolvedValue(null);
  mocks.parseAgentIdFromKey.mockReturnValue("main");
  mocks.mutate.mockImplementation(
    async (
      _storePath: string,
      _sessionKey: string,
      mutate: (existing: Record<string, unknown> | undefined) => Record<string, unknown>,
    ) => {
      const next = mutate(state.current);
      if (next) state.current = next;
      return state.current ?? null;
    },
  );
});

afterEach(async () => {
  await nodeFs.rm(state.stateDir, { recursive: true, force: true });
});

describe("ensureAppendableSession versioned transcript recovery", () => {
  it("rejects an unsafe agent namespace before creating storage", async () => {
    mocks.parseAgentIdFromKey.mockReturnValue("../../");

    await expect(ensureAppendableSession("agent:../../:acp:x")).rejects.toThrow(
      "Invalid append session agent id",
    );
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it("does not let scanned stale metadata redirect the append namespace", async () => {
    state.meta = {
      sessionId: "ghost-session",
      sessionFile: nodePath.join(state.stateDir, "agents", "ghost", "sessions", "ghost.jsonl"),
      updatedAt: 1,
      __agentDir: "ghost",
    };

    const result = await ensureAppendableSession("agent:main:aa:shared-key");

    expect(result.agentId).toBe("main");
    expect(result.sessionId).not.toBe("ghost-session");
    expect(mocks.mutate).toHaveBeenCalledWith(
      nodePath.join(state.stateDir, "agents", "main", "sessions", "sessions.json"),
      "agent:main:aa:shared-key",
      expect.any(Function),
    );
    expect(result.filePath).toContain(`${nodePath.sep}agents${nodePath.sep}main${nodePath.sep}`);
  });

  it("recreates a missing transcript with a v1 header for an existing v1 session", async () => {
    state.meta = state.current = {
      sessionId: "supported-session",
      easySessionVersion: 1,
      updatedAt: 1,
      __agentDir: "main",
    };

    const result = await ensureAppendableSession("agent:main:aa:supported");
    const contents = await nodeFs.readFile(result.filePath, "utf-8");

    expect(result).toMatchObject({
      sessionId: "supported-session",
      created: false,
      easySessionVersion: 1,
    });
    expect(JSON.parse(contents)).toMatchObject({
      id: "supported-session",
      easySessionVersion: 1,
    });
  });

  it("keeps an existing legacy session unmarked when its transcript is missing", async () => {
    state.meta = state.current = {
      sessionId: "legacy-session",
      updatedAt: 1,
      __agentDir: "main",
    };

    const result = await ensureAppendableSession("agent:main:aa:legacy");
    const contents = await nodeFs.readFile(result.filePath, "utf-8");

    expect(result).toMatchObject({
      sessionId: "legacy-session",
      created: false,
    });
    expect(result.easySessionVersion).toBeUndefined();
    expect(contents).toBe("");
    expect(mocks.createEasySessionTranscriptHeader).not.toHaveBeenCalled();
  });

  it("uses a concurrent creator's locked session identity and version", async () => {
    state.current = {
      sessionId: "concurrent-winner",
      easySessionVersion: 1,
      updatedAt: 1,
    };

    const result = await ensureAppendableSession("agent:main:aa:concurrent");

    expect(result).toMatchObject({
      sessionId: "concurrent-winner",
      created: false,
      easySessionVersion: 1,
    });
    expect(state.current?.sessionId).toBe("concurrent-winner");
  });
});
