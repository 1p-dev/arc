import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RespondFn } from "./types.js";

/**
 * `chat.compact` is "Compact now": one call on the compaction service
 * (agents/compaction-request.ts), answered as soon as the request is placed,
 * since a compaction can take minutes. What the service does is its own
 * tests'; here, what the method answers and what it hands the service.
 */

const requestSessionCompaction = vi.hoisted(() => vi.fn());
vi.mock("../../agents/compaction-request.js", () => ({
  requestSessionCompaction,
  liveSessionCompactionDeps: (own: Record<string, unknown>) => ({ live: true, ...own }),
}));

const loadSessionEntry = vi.hoisted(() => vi.fn());
vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  loadSessionEntry,
}));

const { chatCompactHandlers } = await import("./chat-compact.js");

const SESSION_KEY = "agent:main:aa:chat";

async function call(params: Record<string, unknown>) {
  const respond = vi.fn();
  await chatCompactHandlers["chat.compact"]({
    params,
    respond: respond as unknown as RespondFn,
    req: { id: "chat-compact-test" } as never,
    client: null,
    isWebchatConnect: () => false,
    context: {} as never,
  });
  return respond;
}

beforeEach(() => {
  vi.clearAllMocks();
  loadSessionEntry.mockReturnValue({
    cfg: {},
    storePath: "/tmp/player-one-chat-compact/sessions.json",
    store: {},
    entry: { sessionId: "session-1", updatedAt: 1 },
    canonicalKey: SESSION_KEY,
    legacyKey: undefined,
  });
});

describe("chat.compact", () => {
  it("refuses a request without a session key, or with a field it does not take", async () => {
    for (const params of [{}, { sessionKey: " " }, { sessionKey: SESSION_KEY, maxLines: 3 }]) {
      const respond = await call(params);
      expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code: "INVALID_REQUEST" }));
    }
    expect(requestSessionCompaction).not.toHaveBeenCalled();
  });

  it("answers that nothing was compacted for a session with no transcript", async () => {
    loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: "/tmp/x",
      store: {},
      entry: undefined,
      canonicalKey: SESSION_KEY,
    });

    const respond = await call({ sessionKey: SESSION_KEY });

    expect(respond).toHaveBeenCalledWith(true, {
      ok: true,
      key: SESSION_KEY,
      status: "not_compacted",
      reason: "no_session",
      benign: true,
    });
    expect(requestSessionCompaction).not.toHaveBeenCalled();
  });

  it("asks the service as the operator, and answers once, as soon as the episode starts", async () => {
    requestSessionCompaction.mockImplementation(async (_request, deps: { onStarted: (id: string) => void }) => {
      deps.onStarted("cmp-1");
      return { status: "compacted", episodeId: "cmp-1", by: "cache_call" };
    });

    const respond = await call({ sessionKey: SESSION_KEY });

    expect(requestSessionCompaction).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: SESSION_KEY, sessionId: "session-1", source: "user" }),
      expect.objectContaining({ live: true }),
    );
    expect(respond).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith(true, { ok: true, key: SESSION_KEY, status: "started", episodeId: "cmp-1" });
  });

  it("answers with the outcome when the request joins the running turn", async () => {
    requestSessionCompaction.mockResolvedValue({ status: "joined_turn" });

    const respond = await call({ sessionKey: SESSION_KEY });

    expect(respond).toHaveBeenCalledWith(true, { ok: true, key: SESSION_KEY, status: "joined_turn" });
  });

  it("answers a compaction with the fields it always had, without the summary call's usage", async () => {
    requestSessionCompaction.mockResolvedValue({
      status: "compacted",
      episodeId: "cmp-1",
      by: "cache_call",
      tokensAfter: 9_000,
      usage: { input: 1_844, output: 12_373, cacheRead: 697_766, cacheWrite: 0 },
    });

    const respond = await call({ sessionKey: SESSION_KEY });

    expect(respond).toHaveBeenCalledWith(true, {
      ok: true,
      key: SESSION_KEY,
      status: "compacted",
      episodeId: "cmp-1",
      by: "cache_call",
      tokensAfter: 9_000,
    });
  });
});
