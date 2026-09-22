import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A person writes to their own agent inside the chat ANOTHER INSTANCE opened.
 *
 * `chat.appendMessage` with `startTurn` is the one way in. It must reach the
 * queue through the owner's own door, carrying the owner's block, in
 * `interrupt` mode: it starts a turn when the chat is idle and joins the turn
 * that is running when one is, the other instance's included (operator,
 * 2026-09-21). `allow` could not: the peer's row holds the chat's head for the
 * whole turn it started, so an ordinary row behind it waited for that turn to
 * end (mai, 2026-09-22). An ordinary chat must be left exactly as it was: the
 * plugin door, a dedicated turn (`defer`), and no provenance of this module's
 * making.
 *
 * Which chat is hosted is `findA2aHostedConversation`'s answer, doubled here
 * because a unit test has no A2A store; the two doors are doubled because what
 * is pinned is WHICH one the handler picks and WHAT it hands it. The doors
 * themselves are pinned in `gateway/session-input-runtime.test.ts`.
 */

const mocks = vi.hoisted(() => ({
  ensureAppendableSession: vi.fn(),
  findA2aHostedConversation: vi.fn(),
  ownerDoor: vi.fn(),
  pluginDoor: vi.fn(),
  jailed: false,
  /** Whose grant is behind the hosted chat: a paired instance's, or a public link's `@open`. */
  granteePeerId: "peer-1",
}));

// The one fact that says whether a hosted chat still crosses by its agent's
// reply, doubled at its owner.
vi.mock("../../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAgentJailed: () => mocks.jailed,
}));

// Whose grant is behind the chat, which a jailed agent's crossing asks the
// store: its row, and the grant that row names.
vi.mock("../../a2a/store/contexts.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listA2aContextsForSession: () => [{ role: "server", state: "active", grantId: "grant-1", contextKey: "grant:ctx" }],
}));

vi.mock("../../a2a/store/grants.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getA2aGrant: (grantId: string) => ({ grantId, granteePeerId: mocks.granteePeerId, publicationId: "pub-1" }),
}));

vi.mock("../../sessions/chat-attachment-manifest.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureAppendableSession: mocks.ensureAppendableSession,
}));

vi.mock("../../a2a/conversation/admission.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findA2aHostedConversation: mocks.findA2aHostedConversation,
}));

vi.mock("../session-input-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deliverA2aHostedOwnerSessionInput: mocks.ownerDoor,
}));

vi.mock("../../plugins/runtime/index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createPluginRuntime: () => ({ sessionInput: { deliver: mocks.pluginDoor } }),
}));

import { A2A_OPEN_GRANTEE_PEER_ID } from "../../a2a/open/types.js";
import { A2A_HOSTED_OWNER_PROVENANCE } from "../session-input-runtime.js";
import { chatAppendHandlers } from "./chat-append.js";

const HOSTED_SESSION = "agent:ada:a2a:0123456789abcdef";

type Response = { ok: boolean; payload?: unknown };

async function append(params: Record<string, unknown>): Promise<Response> {
  const handler = (chatAppendHandlers as unknown as Record<string, (options: unknown) => Promise<void>>)[
    "chat.appendMessage"
  ];
  let response: Response | undefined;
  await handler?.({
    params,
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
    agentId: "ada",
    sessionId: "sid-1",
    filePath: "unused.jsonl",
    created: false,
    easySessionVersion: 4,
  });
  mocks.ownerDoor.mockResolvedValue({ deliveryId: "owner-delivery", status: "queued" });
  mocks.pluginDoor.mockResolvedValue({ deliveryId: "ordinary-delivery", status: "queued" });
});

afterEach(() => {
  mocks.jailed = false;
  mocks.granteePeerId = "peer-1";
  vi.clearAllMocks();
});

describe("a person's message into a chat another instance opened", () => {
  it("goes through the owner's door, with the owner's block, in the mode that joins a running turn", async () => {
    mocks.findA2aHostedConversation.mockReturnValue({ contextKey: "grant:ctx", role: "server", state: "active" });

    const response = await append({
      sessionKey: HOSTED_SESSION,
      role: "user",
      message: "privately: what did they send?",
      idempotencyKey: "owner-1",
      startTurn: true,
    });

    expect(response).toMatchObject({ ok: true, payload: { deliveryId: "owner-delivery", deliveryStatus: "queued" } });
    expect(mocks.pluginDoor).not.toHaveBeenCalled();
    expect(mocks.ownerDoor).toHaveBeenCalledTimes(1);
    const delivered = mocks.ownerDoor.mock.calls[0]?.[0];
    expect(delivered).toMatchObject({
      sessionKey: HOSTED_SESSION,
      idempotencyKey: "owner-1",
      steerMode: "interrupt",
      input: { kind: "user", text: "privately: what did they send?", inputProvenance: A2A_HOSTED_OWNER_PROVENANCE },
    });
  });

  it("goes through the owner's door in a JAILED agent's connection chat, where only its remote_send crosses", async () => {
    mocks.jailed = true;
    mocks.findA2aHostedConversation.mockReturnValue({ contextKey: "grant:ctx", role: "server", state: "active" });

    const response = await append({
      sessionKey: HOSTED_SESSION,
      role: "user",
      message: "privately: what did they send?",
      idempotencyKey: "owner-jailed-connection-1",
      startTurn: true,
    });

    expect(response).toMatchObject({ ok: true, payload: { deliveryId: "owner-delivery", deliveryStatus: "queued" } });
    expect(mocks.ownerDoor).toHaveBeenCalledTimes(1);
    expect(mocks.ownerDoor.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: HOSTED_SESSION,
      input: { inputProvenance: A2A_HOSTED_OWNER_PROVENANCE },
    });
    expect(mocks.pluginDoor).not.toHaveBeenCalled();
  });

  it("is refused in words, and nothing is queued, on a jailed agent's public link, where its reply still crosses", async () => {
    mocks.jailed = true;
    mocks.granteePeerId = A2A_OPEN_GRANTEE_PEER_ID;
    mocks.findA2aHostedConversation.mockReturnValue({ contextKey: "grant:ctx", role: "server", state: "active" });

    const response = await append({
      sessionKey: HOSTED_SESSION,
      role: "user",
      message: "privately: what did they send?",
      idempotencyKey: "owner-jailed-1",
      startTurn: true,
    });

    expect(response.ok).toBe(false);
    expect(response.payload).toMatchObject({
      error: "no_return_channel",
      message: expect.stringContaining("its answer to a private message from you would be read over there"),
    });
    expect(mocks.ownerDoor).not.toHaveBeenCalled();
    expect(mocks.pluginDoor).not.toHaveBeenCalled();
  });

  it("leaves an ordinary chat on the plugin door, with no provenance of this module's making", async () => {
    mocks.findA2aHostedConversation.mockReturnValue(null);

    const response = await append({
      sessionKey: "agent:ada:main",
      role: "user",
      message: "hello",
      idempotencyKey: "ordinary-1",
      startTurn: true,
    });

    expect(response).toMatchObject({ ok: true, payload: { deliveryId: "ordinary-delivery" } });
    expect(mocks.ownerDoor).not.toHaveBeenCalled();
    expect(mocks.pluginDoor.mock.calls[0]?.[0]?.input).not.toHaveProperty("inputProvenance");
    expect(mocks.pluginDoor.mock.calls[0]?.[0]?.steerMode).toBe("defer");
  });
});
