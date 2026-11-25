import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

const gateway = vi.hoisted(() => ({
  request: vi.fn(),
}));
const transcript = vi.hoisted(() => ({
  loadSessionMeta: vi.fn(),
  resolveSessionFile: vi.fn(),
  readTranscript: vi.fn(),
  parseAgentIdFromKey: vi.fn(),
}));
const events = vi.hoisted(() => ({
  emitSessionIndexUpdated: vi.fn(),
}));

vi.mock("../../runtime/src/agents/tools/sessions/trash-turn-gate.js", () => ({
  // The turn gate has its own suite (trash-turn-gate.test.ts); here every call is the operator's own.
  trashTurnRefusal: () => null,
}));

vi.mock("../../runtime/src/gateway/loopback/client.js", async (importOriginal) => ({
  // importOriginal plus one override: the recovery tools reach the runtime
  // through the loopback client, and there is no runtime in a unit test.
  ...(await importOriginal<Record<string, unknown>>()),
  withLoopbackGateway: async (run: (client: { request: typeof gateway.request }) => unknown) =>
    run({ request: gateway.request }),
}));

vi.mock("../../runtime/src/sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionMeta: transcript.loadSessionMeta,
  resolveSessionFile: transcript.resolveSessionFile,
  parseAgentIdFromKey: transcript.parseAgentIdFromKey,
}));
vi.mock("../../runtime/src/sessions/transcript-read.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readTranscript: transcript.readTranscript,
}));

vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  // importOriginal plus overrides: the seam carries the whole bus, the
  // publishers and the store, and a factory naming only what this file stubs
  // would blank the rest for every other importer in the graph.
  ...(await importOriginal<Record<string, unknown>>()),
  ...events,
}));

vi.mock("../../runtime/src/config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  SessionStore: {
    get: vi.fn(),
    list: vi.fn(() => []),
    mutate: vi.fn(),
  },
}));

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { sessionIndexGet } from "../../runtime/src/chat-catalog/session-index.js";
import { createSessionsAdoptTool } from "../../runtime/src/agents/tools/sessions/session-recovery.js";

let tmpDir = "";

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "session-adopt-index-"));
  setDbPathForTests(nodePath.join(tmpDir, "orchestration.db"));
  vi.clearAllMocks();

  transcript.loadSessionMeta.mockResolvedValue({
    sessionId: "imported-session",
    updatedAt: Date.parse("2026-07-15T10:00:00.000Z"),
  });
  transcript.resolveSessionFile.mockResolvedValue(
    nodePath.join(tmpDir, "imported-session.jsonl"),
  );
  transcript.readTranscript.mockResolvedValue({ entries: [], total: 4, fileBytes: 512 });
  transcript.parseAgentIdFromKey.mockReturnValue("main");

  gateway.request.mockImplementation(async (method: string) => {
    if (method === "sessions.repoint") {
      return {
        ok: true,
        key: "agent:main:aa:imported-session",
        sessionId: "imported-session",
        created: true,
      };
    }
    if (method === "sessions.list") {
      return {
        sessions: [
          {
            key: "agent:main:aa:imported-session",
            sessionId: "imported-session",
            kind: "direct",
            derivedTitle: "Imported conversation",
            lastMessagePreview: "The final imported reply",
            model: "claude-opus-4-8",
            updatedAt: Date.parse("2026-07-15T10:00:00.000Z"),
          },
        ],
      };
    }
    throw new Error(`Unexpected RPC: ${method}`);
  });
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});


/** The operator's own chat on main, which the gate (mocked above) lets through. */
const INSIDE = { agentId: "main", sessionKey: "agent:main:main" };

describe("oc_sessions_adopt session index integration", () => {
  it("imports the adopted transcript metadata into session_index", async () => {
    const tool = createSessionsAdoptTool(INSIDE);
    const result = await tool.execute("call-adopt", {
      key: "agent:main:aa:imported-session",
      sessionId: "imported-session",
    });

    expect(result).toMatchObject({
      status: "ok",
      created: true,
      indexed: true,
      messageCount: 4,
      title: "Imported conversation",
      kind: "direct",
    });
    expect(gateway.request).toHaveBeenNthCalledWith(1, "sessions.repoint", {
      key: "agent:main:aa:imported-session",
      sessionId: "imported-session",
      create: true,
    });
    expect(gateway.request).toHaveBeenNthCalledWith(2, "sessions.list", {
      search: "agent:main:aa:imported-session",
      limit: 10,
      includeDerivedTitles: true,
      includeLastMessage: true,
    });
    expect(transcript.readTranscript).toHaveBeenCalledWith(
      nodePath.join(tmpDir, "imported-session.jsonl"),
      { messagesOnly: true, limit: 0 },
    );

    expect(sessionIndexGet("agent:main:aa:imported-session")).toMatchObject({
      sessionId: "imported-session",
      agentId: "main",
      title: "Imported conversation",
      titleSource: "derived",
      kind: "direct",
      model: "claude-opus-4-8",
      firstText: "Imported conversation",
      lastText: "The final imported reply",
      messageCount: 4,
    });
    expect(events.emitSessionIndexUpdated).toHaveBeenCalledWith(
      "agent:main:aa:imported-session",
      expect.objectContaining({ action: "adopt", messageCount: 4 }),
    );
  });
});
