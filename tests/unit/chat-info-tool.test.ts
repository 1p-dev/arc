import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSessionTranscriptStats: vi.fn(),
  sessionIndexGet: vi.fn(),
  loadSessionMetaPoint: vi.fn(),
  parseAgentIdFromKey: vi.fn(() => "main"),
  resolveSessionFile: vi.fn(),
}));

vi.mock("../../easyclaw/src/gateway/chat-history-index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/gateway/chat-history-index.js")>()),
  getSessionTranscriptStats: mocks.getSessionTranscriptStats,
}));

vi.mock("../../easyclaw/src/chat-catalog/session-index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionIndexGet: mocks.sessionIndexGet,
}));

vi.mock("../../easyclaw/src/sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/sessions/session-files.js")>()),
  loadSessionMetaPoint: mocks.loadSessionMetaPoint,
  parseAgentIdFromKey: mocks.parseAgentIdFromKey,
  resolveSessionFile: mocks.resolveSessionFile,
}));

import { createChatInfoTool } from "../../easyclaw/src/agents/tools/chat-info.js";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveSessionFile.mockResolvedValue("/state/agents/main/sessions/session-1.jsonl");
});

// The tool builds its payload through a helper typed Record<string, unknown>,
// so the result type keeps only `status`. Reading a field back is a check, not
// a property access, and this says which field was missing when it fails.
function stringField(result: unknown, key: string): string {
  const value = (result as Record<string, unknown>)[key];
  if (typeof value !== "string") {
    throw new Error(`expected a string ${key}, got ${JSON.stringify(value)}`);
  }
  return value;
}

describe("chat_info", () => {
  it("combines point-read identity, catalogue metadata, and transcript statistics", async () => {
    mocks.sessionIndexGet.mockReturnValue({
      sessionKey: "agent:main:aa:chat-1",
      sessionId: "catalogue-session",
      agentId: "main",
      projectId: "project-1",
      title: "Cached title",
      titleSource: "derived",
      isPinned: true,
      pinLabel: "Incident",
      isArchived: false,
      kind: "direct",
      messageCount: 40,
      createdAt: "2026-08-12T10:00:00.000Z",
      updatedAt: "2026-08-13T10:00:00.000Z",
      lastTextAt: "2026-08-13T09:59:00.000Z",
    });
    mocks.loadSessionMetaPoint.mockReturnValue({
      sessionId: "session-1",
      updatedAt: Date.parse("2026-08-13T11:00:00.000Z"),
      title: "Authoritative title",
      titleSource: "user",
      channel: "webchat",
      label: "Main chat",
      displayName: "Main chat",
      subject: "Incident review",
      parentSessionKey: "agent:main:aa:parent",
      spawnDepth: 1,
      compactionCount: 4,
    });
    mocks.getSessionTranscriptStats.mockReturnValue({
      transcriptBytes: 123_456,
      itemCount: 47,
      messageCount: 42,
      compactionCount: 2,
    });

    const result = await createChatInfoTool({
      sessionKey: "agent:main:aa:registration",
    }).execute("call-1", {}, { sessionKey: "agent:main:aa:chat-1" });

    expect(mocks.sessionIndexGet).toHaveBeenCalledWith("agent:main:aa:chat-1");
    expect(mocks.loadSessionMetaPoint).toHaveBeenCalledWith("agent:main:aa:chat-1", "main");
    expect(mocks.getSessionTranscriptStats).toHaveBeenCalledWith({
      sessionId: "session-1",
      transcriptPath: "/state/agents/main/sessions/session-1.jsonl",
      sessionKey: "agent:main:aa:chat-1",
    });
    expect(result).toMatchObject({
      status: "ok",
      sessionKey: "agent:main:aa:chat-1",
      sessionId: "session-1",
      agentId: "main",
      title: "Authoritative title",
      titleSource: "user",
      projectId: "project-1",
      isPinned: true,
      pinLabel: "Incident",
      isArchived: false,
      kind: "direct",
      channel: "webchat",
      parentSessionKey: "agent:main:aa:parent",
      spawnDepth: 1,
      messageCount: 42,
      compactionCount: 4,
      transcriptItemCount: 47,
      transcriptBytes: 123_456,
      createdAt: "2026-08-12T10:00:00.000Z",
      updatedAt: "2026-08-13T11:00:00.000Z",
      lastTextAt: "2026-08-13T09:59:00.000Z",
    });
    expect(stringField(result, "note")).not.toContain("site-context");
  });

  it("still returns the chat identity when optional indexes are unavailable", async () => {
    mocks.sessionIndexGet.mockImplementation(() => {
      throw new Error("catalogue unavailable");
    });
    mocks.loadSessionMetaPoint.mockReturnValue({
      sessionId: "session-2",
      updatedAt: Date.parse("2026-08-13T12:00:00.000Z"),
    });
    mocks.resolveSessionFile.mockRejectedValue(new Error("transcript unavailable"));

    const result = await createChatInfoTool({
      sessionKey: "agent:main:aa:chat-2",
    }).execute("call-2", {});

    expect(result).toMatchObject({
      status: "ok",
      sessionKey: "agent:main:aa:chat-2",
      sessionId: "session-2",
      agentId: "main",
      title: null,
      projectId: null,
      messageCount: null,
      compactionCount: null,
      transcriptItemCount: null,
      transcriptBytes: null,
    });
  });

  it("does not trust a cached session id when the authoritative store row is unavailable", async () => {
    mocks.sessionIndexGet.mockReturnValue({
      sessionKey: "agent:main:aa:chat-3",
      sessionId: "stale-catalogue-session",
      agentId: "stale-agent",
      projectId: "project-1",
      title: "Cached title",
    });
    mocks.loadSessionMetaPoint.mockReturnValue(undefined);

    const result = await createChatInfoTool({
      sessionKey: "agent:main:aa:chat-3",
    }).execute("call-3", {});

    expect(result).toMatchObject({
      status: "ok",
      sessionKey: "agent:main:aa:chat-3",
      sessionId: null,
      agentId: "main",
      projectId: "project-1",
      title: "Cached title",
      transcriptItemCount: null,
      transcriptBytes: null,
    });
    expect(mocks.resolveSessionFile).not.toHaveBeenCalled();
    expect(mocks.getSessionTranscriptStats).not.toHaveBeenCalled();
  });
});
