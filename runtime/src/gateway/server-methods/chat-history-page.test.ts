import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn(),
  mutateSessionStoreEntry: vi.fn(),
  readHistoryPage: vi.fn(),
  resolveSessionTranscriptCandidates: vi.fn(),
}));

// A legacy entry read here is upgraded to the current Player One session version
// (sessions/legacy-session-version.ts): the fixture entries carry no version,
// so their pages are read at v1 and the store gets one point update.
vi.mock("../../config/sessions/store.runtime.js", () => ({
  mutateSessionStoreEntry: mocks.mutateSessionStoreEntry,
}));

vi.mock("../session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
  resolveSessionTranscriptCandidates: mocks.resolveSessionTranscriptCandidates,
}));

vi.mock("../chat-history-index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chat-history-index.js")>()),
  readHistoryPage: mocks.readHistoryPage,
  readHistoryPageAsync: async (...args: unknown[]) => mocks.readHistoryPage(...args),
}));

import { missingHistoryRev } from "../chat-history-index.js";
import { chatHistoryPageHandlers } from "./chat-history-page.js";

let directory: string;
let transcriptPath: string;

function handlerOptions(params: Record<string, unknown>, respond = vi.fn()) {
  return {
    req: { id: "history-page", type: "req", method: "chat.history.page", params },
    params,
    client: null,
    isWebchatConnect: () => false,
    respond,
    context: {} as never,
  } as const;
}

function historySource(sessionId: string, sessionFile: string) {
  return {
    storePath: path.join(directory, "sessions.json"),
    entry: { sessionId, sessionFile },
  };
}

function historyPage(overrides: Record<string, unknown> = {}) {
  return {
    messages: [],
    hasMore: false,
    oldestSeq: null,
    totalCount: 0,
    latestSeq: 0,
    lineage: "lineage",
    throughSeq: 0,
    rev: "rev",
    resetRequired: false,
    ...overrides,
  };
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "history-page-handler-"));
  transcriptPath = path.join(directory, "session.jsonl");
  fs.writeFileSync(transcriptPath, "{}\n", "utf8");
  mocks.loadSessionEntry.mockReset().mockReturnValue({
    storePath: path.join(directory, "sessions.json"),
    entry: { sessionId: "session-one", sessionFile: transcriptPath },
  });
  mocks.resolveSessionTranscriptCandidates.mockReset().mockReturnValue([transcriptPath]);
  mocks.mutateSessionStoreEntry.mockReset().mockResolvedValue(null);
  mocks.readHistoryPage.mockReset().mockReturnValue({
    messages: [{ role: "user", content: "hello", __playerOne: { seq: 1 } }],
    hasMore: false,
    oldestSeq: 1,
    totalCount: 1,
    latestSeq: 1,
    lineage: "lineage-one",
    throughSeq: 1,
    rev: "rev-one",
    resetRequired: false,
  });
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("chat.history.page", () => {
  it("serves the core pager response contract", async () => {
    const respond = vi.fn();

    await chatHistoryPageHandlers["chat.history.page"](
      handlerOptions({ sessionKey: "agent:main:main", limit: 25 }, respond),
    );

    expect(mocks.readHistoryPage).toHaveBeenCalledWith("session-one", transcriptPath, {
      limit: 25,
      sessionKey: "agent:main:main",
      playerOneSessionVersion: 1,
    });
    expect(respond).toHaveBeenCalledWith(true, {
      sessionKey: "agent:main:main",
      sessionId: "session-one",
      messages: [{ role: "user", content: "hello", __playerOne: { seq: 1 } }],
      hasMore: false,
      oldestSeq: 1,
      totalCount: 1,
      latestSeq: 1,
      lineage: "lineage-one",
      throughSeq: 1,
      rev: "rev-one",
      resetRequired: false,
      playerOneSessionVersion: 1,
    });
    expect(mocks.loadSessionEntry).toHaveBeenCalledTimes(2);
  });

  it("passes a bounded backward cursor and byte budget to the index reader", async () => {
    const respond = vi.fn();

    await chatHistoryPageHandlers["chat.history.page"](
      handlerOptions(
        {
          sessionKey: "agent:main:main",
          before: 40,
          beforeLineage: "lineage-one",
          limit: 30,
          maxBytes: 16 * 1024,
        },
        respond,
      ),
    );

    expect(mocks.readHistoryPage).toHaveBeenCalledWith("session-one", transcriptPath, {
      sessionKey: "agent:main:main",
      before: 40,
      beforeLineage: "lineage-one",
      limit: 30,
      maxBytes: 16 * 1024,
      playerOneSessionVersion: 1,
    });
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ lineage: "lineage-one" }));
  });

  it("passes first-class session version metadata into the index and response", async () => {
    const respond = vi.fn();
    mocks.loadSessionEntry.mockReturnValue({
      storePath: path.join(directory, "sessions.json"),
      entry: {
        sessionId: "session-one",
        sessionFile: transcriptPath,
        playerOneSessionVersion: 1,
      },
    });
    mocks.readHistoryPage.mockReturnValue({
      ...historyPage(),
      playerOneSessionVersion: 1,
    });

    await chatHistoryPageHandlers["chat.history.page"](handlerOptions({ sessionKey: "agent:main:main" }, respond));

    expect(mocks.readHistoryPage).toHaveBeenCalledWith("session-one", transcriptPath, {
      limit: 50,
      sessionKey: "agent:main:main",
      playerOneSessionVersion: 1,
    });
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ playerOneSessionVersion: 1 }));
  });

  it("reads a legacy chat's page at the current version and upgrades its entry once", async () => {
    const respond = vi.fn();

    await chatHistoryPageHandlers["chat.history.page"](handlerOptions({ sessionKey: "agent:main:main" }, respond));

    expect(mocks.readHistoryPage).toHaveBeenCalledWith("session-one", transcriptPath, {
      limit: 50,
      sessionKey: "agent:main:main",
      playerOneSessionVersion: 1,
    });
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ playerOneSessionVersion: 1 }));
    await vi.waitFor(() => expect(mocks.mutateSessionStoreEntry).toHaveBeenCalledTimes(1));
    expect(mocks.mutateSessionStoreEntry).toHaveBeenCalledWith(
      expect.objectContaining({ storePath: path.join(directory, "sessions.json"), sessionKey: "agent:main:main" }),
    );
  });

  it("returns current metadata without a body when the session id changed", async () => {
    const respond = vi.fn();
    mocks.readHistoryPage.mockReturnValueOnce({
      messages: [],
      hasMore: false,
      oldestSeq: null,
      totalCount: 4,
      latestSeq: 4,
      lineage: "replacement-lineage",
      throughSeq: 4,
      rev: "replacement-rev",
      resetRequired: true,
      resetReason: "cursor_ahead",
    });

    await chatHistoryPageHandlers["chat.history.page"](
      handlerOptions(
        {
          sessionKey: "agent:main:main",
          after: 9,
          afterSessionId: "old-session",
          afterLineage: "old-lineage",
        },
        respond,
      ),
    );

    expect(mocks.readHistoryPage).toHaveBeenCalledWith("session-one", transcriptPath, {
      limit: 50,
      sessionKey: "agent:main:main",
      after: Number.MAX_SAFE_INTEGER,
      playerOneSessionVersion: 1,
    });
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        messages: [],
        sessionId: "session-one",
        resetRequired: true,
        resetReason: "session_changed",
      }),
    );
  });

  it("uses the core error envelope when the session does not exist", async () => {
    const respond = vi.fn();
    mocks.loadSessionEntry.mockReturnValue({ storePath: undefined, entry: undefined });

    await chatHistoryPageHandlers["chat.history.page"](handlerOptions({ sessionKey: "agent:main:missing" }, respond));

    expect(mocks.readHistoryPage).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "INVALID_REQUEST",
        details: { reason: "session_not_found" },
      }),
    );
  });

  it("pages a session whose transcript has not been written yet as EMPTY, not as an invalid request", async () => {
    // N9, v0.3.193 shakedown: four `INVALID_REQUEST: Could not locate transcript
    // file.` answers from chat.history.page in one run (21:45:22Z and
    // 21:45:32Z), with sessions.messages.open -- which reads through this same
    // function -- refusing alongside them. The sessions were real and had just
    // been created; a transcript file does not exist until the first assistant
    // reply lands (engram/concepts/problems/new-chat-transcript-deferral.md), so
    // opening a brand-new chat asks for a file that is not there yet.
    //
    // A session with no transcript has an EMPTY history, not an invalid request,
    // and the HTTP reader already answers exactly that
    // (sessions-history-http.ts:paginateSessionMessages). Two readers of one
    // fact, disagreeing.
    const respond = vi.fn();
    mocks.resolveSessionTranscriptCandidates.mockReturnValue([path.join(directory, "not-written-yet.jsonl")]);

    await chatHistoryPageHandlers["chat.history.page"](handlerOptions({ sessionKey: "agent:main:main" }, respond));

    expect(mocks.readHistoryPage).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        sessionKey: "agent:main:main",
        sessionId: "session-one",
        messages: [],
        hasMore: false,
        totalCount: 0,
        latestSeq: 0,
        oldestSeq: null,
        lineage: null,
        throughSeq: 0,
        resetRequired: false,
      }),
    );
  });

  it("gives the empty page the one revision the indexer compares against", async () => {
    // The rev has a single owner precisely because two spellings of "this
    // session has no transcript" made every such session re-read forever
    // (#522). The empty page borrows that owner rather than inventing a value.
    const respond = vi.fn();
    mocks.resolveSessionTranscriptCandidates.mockReturnValue([path.join(directory, "not-written-yet.jsonl")]);

    await chatHistoryPageHandlers["chat.history.page"](handlerOptions({ sessionKey: "agent:main:main" }, respond));

    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ rev: missingHistoryRev("session-one") }));
  });

  it("still refuses when there is no session at all -- the control", async () => {
    // The empty page is for a session that exists and has written nothing. A
    // sessionKey that resolves to no session is still a caller error, and this
    // is what proves the change above is not simply "never refuse".
    const respond = vi.fn();
    mocks.loadSessionEntry.mockReturnValue({ storePath: undefined, entry: undefined });

    await chatHistoryPageHandlers["chat.history.page"](handlerOptions({ sessionKey: "agent:main:missing" }, respond));

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST", details: { reason: "session_not_found" } }),
    );
  });

  it("discards an old page when the session rolls over during the read", async () => {
    const oldTranscriptPath = path.join(directory, "old-transcript.jsonl");
    fs.writeFileSync(oldTranscriptPath, "{}\n", "utf8");
    mocks.loadSessionEntry
      .mockReset()
      .mockReturnValueOnce(historySource("old-session", oldTranscriptPath))
      .mockReturnValueOnce(historySource("replacement-session", transcriptPath))
      .mockReturnValue(historySource("replacement-session", transcriptPath));
    mocks.resolveSessionTranscriptCandidates
      .mockReset()
      .mockImplementation((_sessionId: string, _storePath: string, sessionFile: string) => [sessionFile]);
    mocks.readHistoryPage
      .mockReset()
      .mockReturnValueOnce(
        historyPage({
          messages: [{ role: "user", content: "stale body", __playerOne: { seq: 1 } }],
          oldestSeq: 1,
          totalCount: 1,
          latestSeq: 1,
          throughSeq: 1,
        }),
      )
      .mockReturnValue(
        historyPage({
          totalCount: 2,
          latestSeq: 2,
          throughSeq: 2,
          lineage: "replacement-lineage",
          rev: "replacement-rev",
          resetRequired: true,
          resetReason: "cursor_ahead",
        }),
      );
    const respond = vi.fn();

    await chatHistoryPageHandlers["chat.history.page"](
      handlerOptions(
        {
          sessionKey: "agent:main:main",
          after: 0,
          afterSessionId: "old-session",
        },
        respond,
      ),
    );

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        sessionId: "replacement-session",
        messages: [],
        totalCount: 2,
        latestSeq: 2,
        resetRequired: true,
        resetReason: "session_changed",
      }),
    );
    expect(mocks.loadSessionEntry).toHaveBeenCalledTimes(4);
    expect(mocks.resolveSessionTranscriptCandidates).toHaveBeenCalledTimes(4);
    expect(mocks.readHistoryPage).toHaveBeenCalledTimes(2);
  });

  it("discards a page when the transcript path is repointed under the same session id", async () => {
    const oldTranscriptPath = path.join(directory, "old-transcript.jsonl");
    fs.writeFileSync(oldTranscriptPath, "{}\n", "utf8");
    mocks.loadSessionEntry
      .mockReset()
      .mockReturnValueOnce(historySource("session-one", oldTranscriptPath))
      .mockReturnValueOnce(historySource("session-one", transcriptPath))
      .mockReturnValue(historySource("session-one", transcriptPath));
    mocks.resolveSessionTranscriptCandidates
      .mockReset()
      .mockImplementation((_sessionId: string, _storePath: string, sessionFile: string) => [sessionFile]);
    mocks.readHistoryPage
      .mockReset()
      .mockReturnValueOnce(
        historyPage({
          messages: [{ role: "user", content: "stale body", __playerOne: { seq: 1 } }],
          oldestSeq: 1,
          totalCount: 1,
          latestSeq: 1,
          throughSeq: 1,
        }),
      )
      .mockReturnValue(
        historyPage({
          messages: [
            { role: "user", content: "replacement one", __playerOne: { seq: 1 } },
            { role: "assistant", content: "replacement two", __playerOne: { seq: 2 } },
          ],
          oldestSeq: 1,
          totalCount: 2,
          latestSeq: 2,
          throughSeq: 2,
          lineage: "replacement-lineage",
          rev: "replacement-rev",
        }),
      );
    const respond = vi.fn();

    await chatHistoryPageHandlers["chat.history.page"](
      handlerOptions(
        {
          sessionKey: "agent:main:main",
          after: 0,
          afterSessionId: "session-one",
        },
        respond,
      ),
    );

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        sessionId: "session-one",
        messages: [
          { role: "user", content: "replacement one", __playerOne: { seq: 1 } },
          { role: "assistant", content: "replacement two", __playerOne: { seq: 2 } },
        ],
        totalCount: 2,
        latestSeq: 2,
        resetRequired: false,
      }),
    );
    expect(mocks.loadSessionEntry).toHaveBeenCalledTimes(4);
    expect(mocks.resolveSessionTranscriptCandidates).toHaveBeenCalledTimes(4);
    expect(mocks.readHistoryPage).toHaveBeenCalledTimes(2);
  });

  it("discards an empty page when its missing transcript path was repointed", async () => {
    const missingTranscriptPath = path.join(directory, "missing-transcript.jsonl");
    mocks.loadSessionEntry
      .mockReset()
      .mockReturnValueOnce(historySource("session-one", missingTranscriptPath))
      .mockReturnValue(historySource("session-one", transcriptPath));
    mocks.resolveSessionTranscriptCandidates
      .mockReset()
      .mockImplementation((_sessionId: string, _storePath: string, sessionFile: string) => [sessionFile]);
    mocks.readHistoryPage.mockReset().mockReturnValue(
      historyPage({
        messages: [{ role: "user", content: "replacement", __playerOne: { seq: 1 } }],
        oldestSeq: 1,
        totalCount: 1,
        latestSeq: 1,
        throughSeq: 1,
      }),
    );
    const respond = vi.fn();

    await chatHistoryPageHandlers["chat.history.page"](
      handlerOptions(
        {
          sessionKey: "agent:main:main",
          after: 0,
          afterSessionId: "session-one",
        },
        respond,
      ),
    );

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        sessionId: "session-one",
        messages: [{ role: "user", content: "replacement", __playerOne: { seq: 1 } }],
        resetRequired: false,
      }),
    );
    expect(mocks.loadSessionEntry).toHaveBeenCalledTimes(3);
    expect(mocks.resolveSessionTranscriptCandidates).toHaveBeenCalledTimes(3);
    expect(mocks.readHistoryPage).toHaveBeenCalledTimes(1);
  });

  it("retries the catch branch when a failed read was repointed", async () => {
    const oldTranscriptPath = path.join(directory, "old-transcript.jsonl");
    fs.writeFileSync(oldTranscriptPath, "{}\n", "utf8");
    mocks.loadSessionEntry
      .mockReset()
      .mockReturnValueOnce(historySource("session-one", oldTranscriptPath))
      .mockReturnValue(historySource("session-one", transcriptPath));
    mocks.resolveSessionTranscriptCandidates
      .mockReset()
      .mockImplementation((_sessionId: string, _storePath: string, sessionFile: string) => [sessionFile]);
    mocks.readHistoryPage
      .mockReset()
      .mockImplementationOnce(() => {
        throw new Error("old transcript disappeared during read");
      })
      .mockReturnValue(
        historyPage({
          messages: [{ role: "user", content: "replacement", __playerOne: { seq: 1 } }],
          oldestSeq: 1,
          totalCount: 1,
          latestSeq: 1,
          throughSeq: 1,
        }),
      );
    const respond = vi.fn();

    await chatHistoryPageHandlers["chat.history.page"](
      handlerOptions(
        {
          sessionKey: "agent:main:main",
          after: 0,
          afterSessionId: "session-one",
        },
        respond,
      ),
    );

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        messages: [{ role: "user", content: "replacement", __playerOne: { seq: 1 } }],
        resetRequired: false,
      }),
    );
    expect(mocks.loadSessionEntry).toHaveBeenCalledTimes(4);
    expect(mocks.resolveSessionTranscriptCandidates).toHaveBeenCalledTimes(4);
    expect(mocks.readHistoryPage).toHaveBeenCalledTimes(2);
  });

  it("stops after the bounded retries instead of returning a repeatedly repointed page", async () => {
    const oldTranscriptPath = path.join(directory, "old-transcript.jsonl");
    fs.writeFileSync(oldTranscriptPath, "{}\n", "utf8");
    mocks.loadSessionEntry
      .mockReset()
      .mockReturnValueOnce(historySource("session-one", oldTranscriptPath))
      .mockReturnValueOnce(historySource("session-one", transcriptPath))
      .mockReturnValueOnce(historySource("session-one", oldTranscriptPath))
      .mockReturnValueOnce(historySource("session-one", transcriptPath))
      .mockReturnValueOnce(historySource("session-one", oldTranscriptPath))
      .mockReturnValueOnce(historySource("session-one", transcriptPath));
    mocks.resolveSessionTranscriptCandidates
      .mockReset()
      .mockImplementation((_sessionId: string, _storePath: string, sessionFile: string) => [sessionFile]);
    mocks.readHistoryPage.mockReset().mockReturnValue(historyPage());
    const respond = vi.fn();

    await chatHistoryPageHandlers["chat.history.page"](
      handlerOptions(
        {
          sessionKey: "agent:main:main",
          after: 0,
          afterSessionId: "session-one",
        },
        respond,
      ),
    );

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "UNAVAILABLE",
        retryable: true,
        details: { reason: "session_changed_during_read" },
      }),
    );
    expect(mocks.loadSessionEntry).toHaveBeenCalledTimes(6);
    expect(mocks.resolveSessionTranscriptCandidates).toHaveBeenCalledTimes(6);
    expect(mocks.readHistoryPage).toHaveBeenCalledTimes(3);
  });

  it("threads entry-window params and typed miss resolution through the RPC", async () => {
    mocks.readHistoryPage.mockReturnValue(
      historyPage({
        resolution: {
          state: "summarised",
          compaction: { operationId: "op-1", compactionEntryId: "compaction-1" },
        },
      }),
    );
    const respond = vi.fn();

    await chatHistoryPageHandlers["chat.history.page"](
      handlerOptions(
        {
          sessionKey: "agent:main:main",
          limit: 25,
          aroundEntryId: "entry-7",
          aroundTs: 1_786_000_000_000,
        },
        respond,
      ),
    );

    expect(mocks.readHistoryPage).toHaveBeenCalledWith("session-one", transcriptPath, {
      limit: 25,
      sessionKey: "agent:main:main",
      aroundEntryId: "entry-7",
      aroundTs: 1_786_000_000_000,
      playerOneSessionVersion: 1,
    });
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        resolution: {
          state: "summarised",
          compaction: { operationId: "op-1", compactionEntryId: "compaction-1" },
        },
      }),
    );
  });

  it("returns the replacement id after a successful alias-resolved entry window", async () => {
    mocks.readHistoryPage.mockReturnValue(
      historyPage({
        messages: [{ role: "user", content: "replacement" }],
        resolvedEntryId: "entry-7-replacement",
      }),
    );
    const respond = vi.fn();

    await chatHistoryPageHandlers["chat.history.page"](
      handlerOptions(
        {
          sessionKey: "agent:main:main",
          aroundEntryId: "entry-7",
          aroundTs: 1_786_000_000_000,
        },
        respond,
      ),
    );

    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ resolvedEntryId: "entry-7-replacement" }));
  });

  it("threads turn ranges through the RPC", async () => {
    const respond = vi.fn();

    await chatHistoryPageHandlers["chat.history.page"](
      handlerOptions({ sessionKey: "agent:main:main", turnRange: { from: 4, to: 6 } }, respond),
    );

    expect(mocks.readHistoryPage).toHaveBeenCalledWith("session-one", transcriptPath, {
      limit: 50,
      sessionKey: "agent:main:main",
      turnRange: { from: 4, to: 6 },
      playerOneSessionVersion: 1,
    });
  });

  it.each([
    {
      name: "both cursor directions",
      params: { sessionKey: "agent:main:main", before: 5, after: 2 },
    },
    {
      name: "a session cursor without after",
      params: { sessionKey: "agent:main:main", afterSessionId: "session-one" },
    },
    {
      name: "a lineage cursor without after",
      params: { sessionKey: "agent:main:main", afterLineage: "lineage-one" },
    },
    {
      name: "a timestamp without an entry id",
      params: { sessionKey: "agent:main:main", aroundTs: 1_786_000_000_000 },
    },
    {
      name: "a reversed turn range",
      params: { sessionKey: "agent:main:main", turnRange: { from: 5, to: 4 } },
    },
  ])("rejects ambiguous history params: $name", async ({ params }) => {
    const respond = vi.fn();

    await chatHistoryPageHandlers["chat.history.page"](handlerOptions(params, respond));

    expect(mocks.readHistoryPage).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "INVALID_REQUEST",
        message: expect.stringContaining("invalid chat.history.page params"),
      }),
    );
  });
});
