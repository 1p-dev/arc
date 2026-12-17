import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setOperatorTeamChatDisplay } from "../../flowdown/runtime/operator-card.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";

const mocks = vi.hoisted(() => ({
  ensureAppendableSession: vi.fn(),
  sessionIndexOnStart: vi.fn(),
  sessionIndexOnMessage: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
  hasReadingSurface: vi.fn(() => false),
  sessionMetaEntries: new Map<string, { teamChatDisplay?: string; startedBy?: string }>(),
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

vi.mock("../../sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionMetaPoint: (sessionKey: string) => mocks.sessionMetaEntries.get(sessionKey),
}));

import { chatAppendHandlers } from "./chat-append.js";

const logGateway = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const OP_CHAT = "agent:main:aa:append-visible-text-1";

let directory = "";
let transcriptPath = "";

async function appendMessage(params: {
  sessionKey?: string;
  role: "assistant" | "user";
  message: string;
  displayText?: string;
}) {
  const handler = chatAppendHandlers["chat.appendMessage"] as unknown as (opts: {
    params: Record<string, unknown>;
    context: { logGateway: typeof logGateway };
    respond: (ok: boolean, payload?: unknown) => void;
  }) => Promise<void>;
  mocks.ensureAppendableSession.mockResolvedValue({
    sessionId: "sid-append-1",
    agentId: "main",
    filePath: transcriptPath,
    created: false,
    playerOneSessionVersion: 2,
  });
  let response: { ok: boolean; payload?: unknown } | undefined;
  await handler({
    params: {
      sessionKey: params.sessionKey ?? OP_CHAT,
      role: params.role,
      message: params.message,
      ...(params.displayText !== undefined ? { displayText: params.displayText } : {}),
    },
    context: { logGateway },
    respond: (ok: boolean, payload?: unknown) => {
      response = { ok, payload };
    },
  });
  return response;
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "chat-append-visible-text-"));
  transcriptPath = path.join(directory, "session.jsonl");
  fs.writeFileSync(transcriptPath, "", "utf-8");
  setOrchestrationDbPathForTests(":memory:");
  vi.clearAllMocks();
  mocks.hasReadingSurface.mockReturnValue(false);
  mocks.sessionMetaEntries.clear();
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
});

describe("chat.appendMessage visible-text unread and preview rules (T-1214)", () => {
  it("marks silent tokens and empty-after-stripping assistant appends internal with unread: undefined", async () => {
    const hiddenInputs = [
      "NO_REPLY",
      "  NO_REPLY\n",
      "SENTRY_OK",
      "HEARTBEAT_OK",
      "SENTRY_ACK",
      "REPLY_SKIP",
      "ANNOUNCE_SKIP",
      "<think>Just reasoning</think>",
      "<think>Quiet</think>\nNO_REPLY",
      "[[reply_to_current]]",
      "[[audio_as_voice]]",
      "[*] Checking build logs",
      "[[e:say]][[/e:say]]",
      "<!-- hidden comment -->",
    ];

    for (const message of hiddenInputs) {
      mocks.sessionIndexOnMessage.mockClear();
      const res = await appendMessage({ role: "assistant", message });
      expect(res?.ok, message).toBe(true);
      expect(mocks.sessionIndexOnMessage, message).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionKey: OP_CHAT,
          role: "assistant",
          internal: true,
          unread: undefined,
        }),
      );
    }
  });

  it("passes cleaned visible preview text and unread: true for visible assistant appends", async () => {
    const res = await appendMessage({
      role: "assistant",
      message: "<think>Checking</think>\n[*] Working...\n\nAll set.",
    });
    expect(res?.ok).toBe(true);
    expect(mocks.sessionIndexOnMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionKey: OP_CHAT,
        role: "assistant",
        text: "All set.",
        unread: true,
      }),
    );
    expect(mocks.sessionIndexOnMessage.mock.calls.at(-1)?.[0]).not.toHaveProperty("internal", true);
  });

  it("respects team_chat_display hide, compact, and show on team-chat appends", async () => {
    // hide: neither unread nor preview update.
    setOperatorTeamChatDisplay("hide");
    mocks.sessionIndexOnMessage.mockClear();
    await appendMessage({ role: "assistant", message: "[Team Chat Message]: Helper done" });
    expect(mocks.sessionIndexOnMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionKey: OP_CHAT,
        role: "assistant",
        internal: true,
        unread: undefined,
      }),
    );

    // per-chat compact overrides operator hide: counts when visible & unwatched.
    mocks.sessionMetaEntries.set(OP_CHAT, { teamChatDisplay: "compact" });
    mocks.sessionIndexOnMessage.mockClear();
    await appendMessage({ role: "assistant", message: "[Team Chat Message]: Helper done" });
    expect(mocks.sessionIndexOnMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionKey: OP_CHAT,
        role: "assistant",
        text: "Helper done",
        unread: true,
      }),
    );

    // watched chat under show: unread is false (keeps chat read).
    mocks.sessionMetaEntries.set(OP_CHAT, { teamChatDisplay: "show" });
    mocks.hasReadingSurface.mockReturnValue(true);
    mocks.sessionIndexOnMessage.mockClear();
    await appendMessage({ role: "assistant", message: "[Team Chat Message]: Helper done" });
    expect(mocks.sessionIndexOnMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionKey: OP_CHAT,
        role: "assistant",
        text: "Helper done",
        unread: false,
      }),
    );
  });
});
