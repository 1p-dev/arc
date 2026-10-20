import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `chat.appendMessage` is where the web chat's messages are accepted, so it is
 * where a jailed chat's web uploads move into the chat's own folder
 * (`sessions/jailed-chat-web-uploads.ts`, A4 review round 2). What is pinned
 * here is the wiring: the message the turn is queued with is the one the
 * placement returned. The placement itself is pinned in its own test.
 */

const mocks = vi.hoisted(() => ({
  ensureAppendableSession: vi.fn(),
  deliver: vi.fn(),
  place: vi.fn(),
}));

vi.mock("../../sessions/chat-attachment-manifest.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureAppendableSession: mocks.ensureAppendableSession,
}));

vi.mock("../../a2a/conversation/admission.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isA2aHostedChat: () => false,
}));

vi.mock("../../plugins/runtime/index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createPluginRuntime: () => ({ sessionInput: { deliver: mocks.deliver } }),
}));

vi.mock("../../sessions/jailed-chat-web-uploads.js", () => ({
  placeJailedChatWebUploads: mocks.place,
}));

import { chatAppendHandlers } from "./chat-append.js";

const SESSION = "agent:visitors:main";
const manifest = (filePath: string) =>
  `<chat-attachments>${JSON.stringify([
    { workspaceId: "ws-visitors", path: filePath, fileName: "plan.pdf", mimeType: "application/pdf", size: 4 },
  ])}</chat-attachments>`;
const SENT = `Here is the plan\n\n${manifest("attachments/2026/oct/20/plan.pdf")}`;
const PLACED = `Here is the plan\n\n${manifest("media/inbound/0123456789abcdef0123456789abcdef/plan.pdf")}`;

const CHAT_UI = { connect: { role: "operator", scopes: ["operator.admin"], client: { id: "webchat-ui" } } };

async function append(
  params: Record<string, unknown>,
  client: Record<string, unknown> = CHAT_UI,
): Promise<{ ok: boolean; payload?: unknown }> {
  const handler = (chatAppendHandlers as unknown as Record<string, (options: unknown) => Promise<void>>)[
    "chat.appendMessage"
  ];
  let response: { ok: boolean; payload?: unknown } | undefined;
  await handler?.({
    params,
    client,
    context: { logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } },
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
  mocks.ensureAppendableSession.mockResolvedValue({
    agentId: "visitors",
    sessionId: "sid-1",
    filePath: "unused.jsonl",
    created: false,
    playerOneSessionVersion: 4,
  });
  mocks.deliver.mockResolvedValue({ deliveryId: "delivery-1", status: "queued" });
  mocks.place.mockImplementation(async ({ message }: { message: string }) => (message === SENT ? PLACED : message));
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("a web chat message with attachments", () => {
  it("queues the turn with the message the placement returned", async () => {
    const response = await append({
      sessionKey: SESSION,
      role: "user",
      message: SENT,
      idempotencyKey: "send-1",
      startTurn: true,
    });

    expect(response).toMatchObject({ ok: true });
    expect(mocks.place).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: SESSION, message: SENT }));
    expect(mocks.deliver.mock.calls[0]?.[0]).toMatchObject({ input: { kind: "user", text: PLACED } });
  });

  it("leaves another client's append as it was", async () => {
    await append(
      { sessionKey: SESSION, role: "user", message: SENT, idempotencyKey: "send-2", startTurn: true },
      { connect: { role: "operator", scopes: ["operator.admin"], client: { id: "cli" } } },
    );

    expect(mocks.place).not.toHaveBeenCalled();
    expect(mocks.deliver.mock.calls[0]?.[0]).toMatchObject({ input: { kind: "user", text: SENT } });
  });
});
