import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ensureAppendableSession: vi.fn(),
  sessionIndexOnStart: vi.fn(),
  sessionIndexOnMessage: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
  hasReadingSurface: vi.fn(() => false),
}));

vi.mock("../../sessions/chat-attachment-manifest.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureAppendableSession: mocks.ensureAppendableSession,
}));

vi.mock("../../chat-catalog/session-index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionIndexOnStart: mocks.sessionIndexOnStart,
  sessionIndexOnMessage: mocks.sessionIndexOnMessage,
}));

vi.mock("../../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexUpdated: mocks.emitSessionIndexUpdated,
}));

vi.mock("../../sessions/surface-presence.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasReadingSurface: mocks.hasReadingSurface,
}));

import { chatAppendHandlers } from "./chat-append.js";

const logGateway = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

let directory = "";
let transcriptPath = "";

async function appendAssistant(sessionKey: string) {
  const handler = chatAppendHandlers["chat.appendMessage"] as unknown as (opts: {
    params: Record<string, unknown>;
    context: { logGateway: typeof logGateway };
    respond: (ok: boolean, payload?: unknown) => void;
  }) => Promise<void>;
  mocks.ensureAppendableSession.mockResolvedValue({
    sessionId: "sid-1",
    agentId: "main",
    filePath: transcriptPath,
    created: false,
    playerOneSessionVersion: 2,
  });
  let response: { ok: boolean; payload?: unknown } | undefined;
  await handler({
    params: {
      sessionKey,
      role: "assistant",
      message: "Hello from append",
    },
    context: { logGateway },
    respond: (ok: boolean, payload?: unknown) => {
      response = { ok, payload };
    },
  });
  return response;
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "chat-append-unread-worker-"));
  transcriptPath = path.join(directory, "session.jsonl");
  fs.writeFileSync(transcriptPath, "", "utf-8");
  vi.clearAllMocks();
  mocks.hasReadingSurface.mockReturnValue(false);
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("chat.appendMessage unread eligibility (T-1214 part 1b)", () => {
  it("marks a top-level operator chat unread and leaves worker/non-chat appends unread: undefined", async () => {
    const okOp = await appendAssistant("agent:main:aa:operator-chat-1");
    expect(okOp?.ok).toBe(true);
    expect(mocks.sessionIndexOnMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:aa:operator-chat-1",
        unread: true,
      }),
    );

    for (const workerKey of [
      "agent:arc-coder:acp:worker-1",
      "agent:main:subagent:helper-1",
      "agent:main:a2a:peer-1",
      "agent:main:cron:nightly:run:1",
      "agent:passthrough:ext:client-1",
    ]) {
      mocks.sessionIndexOnMessage.mockClear();
      const res = await appendAssistant(workerKey);
      expect(res?.ok).toBe(true);
      expect(mocks.sessionIndexOnMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionKey: workerKey,
          unread: undefined,
        }),
      );
    }
  });
});
