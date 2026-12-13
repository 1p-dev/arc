import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { USER_PROMPT_ANSWER_UNVERIFIED_ENTRY_TYPE } from "../../agents/tools/user-prompt-verify.js";

const mocks = vi.hoisted(() => ({
  ensureAppendableSession: vi.fn(),
  sessionIndexOnStart: vi.fn(),
  sessionIndexOnMessage: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
  hasReadingSurface: vi.fn(() => false),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true })),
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

vi.mock("../system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  appendSystemEntryInSessionLane: mocks.appendSystemEntryInSessionLane,
}));

import { chatAppendHandlers } from "./chat-append.js";

const SESSION = "agent:ada:main";
const logGateway = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

let directory = "";
let transcriptPath = "";

async function append(
  params: Record<string, unknown>,
  client?: Record<string, unknown>,
): Promise<{ ok: boolean; payload?: unknown }> {
  const handler = (chatAppendHandlers as Record<string, (...args: any[]) => Promise<void>>)["chat.appendMessage"];
  let response: { ok: boolean; payload?: unknown } | undefined;
  await handler({
    params,
    client,
    context: { logGateway },
    respond: (ok: boolean, payload?: unknown) => {
      response = { ok, payload };
    },
  });
  if (!response) {
    throw new Error("chat.appendMessage did not respond");
  }
  return response;
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "chat-append-user-prompt-"));
  transcriptPath = path.join(directory, "sid-1.jsonl");
  fs.writeFileSync(transcriptPath, "", "utf-8");
  vi.clearAllMocks();
  mocks.ensureAppendableSession.mockResolvedValue({
    agentId: "ada",
    sessionId: "sid-1",
    filePath: transcriptPath,
    created: false,
    playerOneSessionVersion: 2,
  });
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("chat.appendMessage (startTurn: false) runs prompt-answer verification (S2-3)", () => {
  it("persists a user-prompt-answer-unverified entry when a user message carries a prompt-response marker", async () => {
    const marker = 'Answer <!-- user_prompt_response:prompt-123 {"skipped":false,"answers":{"ok":"yes"}} -->';
    const result = await append(
      {
        sessionKey: SESSION,
        role: "user",
        message: marker,
        idempotencyKey: "idem-1",
        startTurn: false,
      },
      {
        connect: { scopes: ["operator.write"] },
        internal: {
          platformCaller: {
            kind: "api_key",
            keyId: "key-1",
            actor: "scoped-app",
            owner: false,
          },
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(mocks.appendSystemEntryInSessionLane).toHaveBeenCalledOnce();
    expect(mocks.appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: SESSION,
        type: USER_PROMPT_ANSWER_UNVERIFIED_ENTRY_TYPE,
        severity: "warn",
        idempotencyKey: `idem-1:${USER_PROMPT_ANSWER_UNVERIFIED_ENTRY_TYPE}`,
        data: expect.objectContaining({
          reason: "door_not_operator",
          path: "chat-append",
          promptId: "prompt-123",
        }),
      }),
    );
  });

  it("writes no unverified system entry for plain user messages without a prompt-response marker", async () => {
    const result = await append(
      {
        sessionKey: SESSION,
        role: "user",
        message: "Ordinary message with no marker.",
        startTurn: false,
      },
      { connect: { scopes: ["operator.admin"] } },
    );

    expect(result.ok).toBe(true);
    expect(mocks.appendSystemEntryInSessionLane).not.toHaveBeenCalled();
  });

  it("does not run prompt-answer verification on assistant messages", async () => {
    const marker = 'Quoted <!-- user_prompt_response:prompt-123 {"skipped":false,"answers":{}} -->';
    const result = await append(
      {
        sessionKey: SESSION,
        role: "assistant",
        message: marker,
        startTurn: false,
      },
      { connect: { scopes: ["operator.admin"] } },
    );

    expect(result.ok).toBe(true);
    expect(mocks.appendSystemEntryInSessionLane).not.toHaveBeenCalled();
  });
});
