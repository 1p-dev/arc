/**
 * End-to-end delivery-failure notice tests for Inbox replies and answers through
 * `createGatewaySessionInputDeliveryService` against a real SQLite 1p.db:
 *
 * 1. Words-only Inbox reply (`deliverInboxReplyTurn`): when the queue gives up,
 *    the `session-input-failed` notice preserves the exact words and marks
 *    `data.inboxKind = "reply"` and `data.cardOnly = true`.
 * 2. File Inbox reply failing before persistence (`kind: "user"` with
 *    `inboxThread` and `<chat-attachments>` manifest): preserves the clean words
 *    and attached file names without raw manifest XML.
 * 3. Relayed channel reply (`relayOperatorReplyToChat`, no `inboxThread`):
 *    preserves the reply words with `inboxKind = "reply"` and `cardOnly = true`.
 * 4. Pressed choice and typed answer (`returnOperatorAnswerToChat`, no
 *    `inboxThread`): names the question, says the answer didn't reach the agent,
 *    preserves the choice/answer verbatim, and sets `inboxKind = "answer"` and
 *    `cardOnly = true`. Pre-upgrade `answered` rows without `questionText` or
 *    `answerText` still classify cleanly without parsing English text.
 * 5. Non-Inbox dropped rows (control) keep the unchanged default notice without
 *    `inboxKind` or `cardOnly`.
 * 6. Privacy boundary: the emitted Inbox `session-input-failed` transcript row
 *    is visible only to owner-authorized connections and is omitted for
 *    non-owner clients, live non-owner broadcasts, sandboxed readers, read-only
 *    shared snapshots, model context, and search memory.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OperatorRequest } from "../../channels/operator/registry.js";
import {
  deliverInboxReplyTurn,
  installOperatorChatBridge,
  operatorRequestTurnInput,
  relayOperatorReplyToChat,
  returnOperatorAnswerToChat,
} from "../../channels/operator/request-entries.js";
import { ADMIN_SCOPE } from "../../gateway/method-scopes.js";
import {
  filterMessagesForClient,
  isCardOnlyBroadcastEvent,
  isOwnerVisibilityClient,
} from "../../gateway/owner-failure-visibility.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../../gateway/protocol/client-info.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import type { AppendSystemEntryParams } from "../../gateway/system-entry.js";
import { getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { appendAttachmentManifestToText } from "../../sessions/chat-attachment-manifest-codec.js";
import { filterTranscriptMessagesForNonOwner } from "../../sessions/owner-failure-redaction.js";
import { buildSystemEntryMessage, systemEntryMemoryPolicy } from "../../sessions/system-entry.js";
import { buildReadonlyItems } from "../../sharing/readonly/snapshot-build.js";
import { prepareSystemMessagesForModel } from "../system-message-context.js";
import { historyForSandboxedReader } from "../tools/sessions-history-format.js";
import { createSessionInputQueueStore } from "./store.js";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn((sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    entry: { sessionId: `sid:${sessionKey}` },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  })),
  appendSystemEntryInSessionLane: vi.fn(async (_entry: AppendSystemEntryParams) => ({ ok: true })),
  appendInlineUserTurnRejectionSystemEntry: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
}));

vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: () => false,
  steerIntoActiveRun: () => false,
  withdrawMidTurnSteer: () => "unknown",
}));

vi.mock("../../gateway/system-entry.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../gateway/system-entry.js")>();
  return {
    ...original,
    appendSystemEntryInSessionLane: mocks.appendSystemEntryInSessionLane,
  };
});

vi.mock("../../gateway/inline-user-turn-limit.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../gateway/inline-user-turn-limit.js")>();
  return {
    ...original,
    appendInlineUserTurnRejectionSystemEntry: mocks.appendInlineUserTurnRejectionSystemEntry,
  };
});

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

const START = Date.UTC(2026, 11, 25, 10, 0, 0);

let scratch = "";
let now = START;
let services: Array<ReturnType<typeof createGatewaySessionInputDeliveryService>> = [];
let uninstallBridge: (() => void) | undefined;

type GatewayServiceParams = Parameters<typeof createGatewaySessionInputDeliveryService>[0];

function createFailingService(overrides?: { prepareAttachments?: GatewayServiceParams["prepareAttachments"] }) {
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const service = createGatewaySessionInputDeliveryService({
    store,
    now: () => now,
    logger,
    subagent: {
      waitForRun: async () => ({ status: "error" as const, error: "provider temporarily unavailable" }),
    },
    runFromStoredAuthority: async () => ({ runId: "run-failed" }),
    ...(overrides?.prepareAttachments ? { prepareAttachments: overrides.prepareAttachments } : {}),
  });
  services.push(service);
  return { service, store, logger };
}

async function exhaustRetries(service: ReturnType<typeof createGatewaySessionInputDeliveryService>) {
  service.start();
  for (let i = 0; i < 6; i += 1) {
    await service.waitForIdle();
    now += 10_000;
    await service.drainNow();
  }
  await service.waitForIdle();
}

function makeRequest(overrides?: Partial<OperatorRequest>): OperatorRequest {
  return {
    id: "req_101",
    token: "tok_101",
    question: "Deploy the staging build now?",
    source: { kind: "agent", agentId: "main", sessionKey: "agent:main:work" },
    urgency: "normal",
    channels: ["in-app"],
    status: "pending",
    createdAt: "2026-12-25T09:55:00.000Z",
    revision: 1,
    updatedAt: "2026-12-25T09:55:00.000Z",
    ...overrides,
  };
}

function makeClient(role: string, scopes: string[], internal?: GatewayClient["internal"]): GatewayClient {
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role,
      scopes,
      client: {
        id: GATEWAY_CLIENT_IDS.WEBCHAT_UI,
        version: "1.0.0",
        platform: "web",
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
      },
    },
    connId: "conn-test",
    ...(internal ? { internal } : {}),
  };
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-inbox-failure-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  now = START;
  services = [];
  mocks.loadSessionEntry.mockClear();
  mocks.appendSystemEntryInSessionLane.mockClear();
});

afterEach(() => {
  uninstallBridge?.();
  uninstallBridge = undefined;
  for (const service of services.splice(0)) {
    service.stop();
  }
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("Inbox reply and answer failure notices in session-input", () => {
  it("preserves exact words of a dropped words-only Inbox reply and sets inboxKind='reply' + cardOnly", async () => {
    const { service, logger } = createFailingService();
    uninstallBridge = installOperatorChatBridge({
      appendPassive: async () => undefined,
      deliverTurn: async (params) =>
        await service.deliver({
          sessionKey: params.sessionKey,
          idempotencyKey: params.idempotencyKey,
          steerMode: params.steerMode,
          input: operatorRequestTurnInput(params.input),
        }),
      chatTitle: () => "Release thread",
    });

    const words = "Hold off until the smoke check finishes.\nPing me when green.";
    const res = await deliverInboxReplyTurn({
      request: makeRequest(),
      targetSessionKey: "agent:main:work",
      text: words,
      via: "in-app",
      idempotencyKey: "inbox-reply-words-1",
      repliedAsOperator: true,
    });
    expect(res.delivered).toBe(true);

    await exhaustRetries(service);

    expect(
      service.deliveryStatus({ sessionKey: "agent:main:work", idempotencyKey: "inbox-reply-words-1" }),
    ).toMatchObject({ status: "dropped" });

    expect(mocks.appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);
    const notice = mocks.appendSystemEntryInSessionLane.mock.calls[0]?.[0];
    expect(notice).toMatchObject({
      sessionKey: "agent:main:work",
      type: "session-input-failed",
      severity: "warn",
      data: {
        source: "session-input",
        inboxKind: "reply",
        cardOnly: true,
      },
    });
    expect(notice?.text).toContain("reply from the Inbox");
    expect(notice?.text).toContain(words);

    // Operator words are never written to runtime logs.
    const logged = [...logger.debug.mock.calls, ...logger.info.mock.calls, ...logger.warn.mock.calls]
      .flat()
      .map(String)
      .join("\n");
    expect(logged).not.toContain("smoke check finishes");
  });

  it("preserves clean words and file names when a file Inbox reply fails before persistence", async () => {
    const { service } = createFailingService({
      prepareAttachments: async () => {
        throw new Error("workspace file unreadable");
      },
    });

    const manifestText = appendAttachmentManifestToText("Check the second chart.", [
      {
        workspaceId: "ws-1",
        path: "uploads/chart.png",
        fileName: "chart.png",
        mimeType: "image/png",
        size: 1234,
      },
    ]);

    await service.deliver({
      sessionKey: "agent:main:work",
      idempotencyKey: "inbox-reply-file-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: manifestText,
        attachments: [
          {
            workspaceId: "ws-1",
            path: "uploads/chart.png",
            fileName: "chart.png",
            mimeType: "image/png",
            size: 1234,
          },
        ],
        inboxThread: { requestId: "req_101", start: 0, end: 0 },
      },
    });

    await exhaustRetries(service);

    expect(mocks.appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);
    const notice = mocks.appendSystemEntryInSessionLane.mock.calls[0]?.[0];
    expect(notice).toMatchObject({
      type: "session-input-failed",
      data: {
        inboxKind: "reply",
        cardOnly: true,
      },
    });
    expect(notice?.text).toContain("Check the second chart.");
    expect(notice?.text).toContain("chart.png");
    expect(notice?.text).not.toContain("<chat-attachments>");
  });

  it("handles a file-only Inbox reply (no typed words) cleanly", async () => {
    const { service } = createFailingService({
      prepareAttachments: async () => {
        throw new Error("workspace file unreadable");
      },
    });

    const manifestText = appendAttachmentManifestToText("", [
      {
        workspaceId: "ws-1",
        path: "uploads/notes.pdf",
        fileName: "notes.pdf",
        mimeType: "application/pdf",
        size: 4096,
      },
    ]);

    await service.deliver({
      sessionKey: "agent:main:work",
      idempotencyKey: "inbox-reply-file-only",
      steerMode: "defer",
      input: {
        kind: "user",
        text: manifestText,
        attachments: [
          {
            workspaceId: "ws-1",
            path: "uploads/notes.pdf",
            fileName: "notes.pdf",
            mimeType: "application/pdf",
            size: 4096,
          },
        ],
        inboxThread: { requestId: "req_101", start: 0, end: 0 },
      },
    });

    await exhaustRetries(service);

    const notice = mocks.appendSystemEntryInSessionLane.mock.calls[0]?.[0];
    expect(notice).toMatchObject({
      type: "session-input-failed",
      data: { inboxKind: "reply", cardOnly: true },
    });
    expect(notice?.text).toContain("notes.pdf");
    expect(notice?.text).not.toContain("<chat-attachments>");
  });

  it("preserves words for a relayed channel reply without inboxThread", async () => {
    const { service } = createFailingService();
    uninstallBridge = installOperatorChatBridge({
      appendPassive: async () => undefined,
      deliverTurn: async (params) =>
        await service.deliver({
          sessionKey: params.sessionKey,
          idempotencyKey: params.idempotencyKey,
          steerMode: params.steerMode,
          input: operatorRequestTurnInput(params.input),
        }),
      chatTitle: () => "Release thread",
    });

    const relayed = await relayOperatorReplyToChat({
      request: makeRequest({ status: "answered", expectReply: false }),
      text: "Wait until Monday morning.",
      via: "telegram",
      replySessionKey: "agent:main:telegram:direct:1",
      replyMessageId: "tg-42",
    });
    expect(relayed).toBe(true);

    await exhaustRetries(service);

    expect(mocks.appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);
    const notice = mocks.appendSystemEntryInSessionLane.mock.calls[0]?.[0];
    expect(notice).toMatchObject({
      sessionKey: "agent:main:work",
      type: "session-input-failed",
      data: {
        inboxKind: "reply",
        cardOnly: true,
      },
    });
    expect(notice?.text).toContain("Wait until Monday morning.");
  });

  it("names the question and preserves a pressed choice ('Approve') when returnOperatorAnswerToChat fails (no inboxThread)", async () => {
    const { service } = createFailingService();
    uninstallBridge = installOperatorChatBridge({
      appendPassive: async () => undefined,
      deliverTurn: async (params) =>
        await service.deliver({
          sessionKey: params.sessionKey,
          idempotencyKey: params.idempotencyKey,
          steerMode: params.steerMode,
          input: operatorRequestTurnInput(params.input),
        }),
      chatTitle: () => "Release thread",
    });

    const answered = makeRequest({
      id: "req_202",
      question: "Publish release 4.0.82 to staging?",
      options: ["Approve", "Hold"],
      status: "answered",
      answer: "Approve",
      answeredAt: "2026-12-25T10:00:00.000Z",
      answeredVia: "in-app",
    });
    const handed = await returnOperatorAnswerToChat(answered.source, answered, { answeredAsOperator: true });
    expect(handed.handled).toBe(true);

    await exhaustRetries(service);

    expect(mocks.appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);
    const notice = mocks.appendSystemEntryInSessionLane.mock.calls[0]?.[0];
    expect(notice).toMatchObject({
      sessionKey: "agent:main:work",
      type: "session-input-failed",
      severity: "warn",
      data: {
        source: "session-input",
        inboxKind: "answer",
        cardOnly: true,
      },
    });
    expect(notice?.text).toContain("Publish release 4.0.82 to staging?");
    expect(notice?.text).toContain("didn't reach the agent");
    expect(notice?.text).toContain("Approve");
  });

  it("names the question and preserves a multi-line typed answer when returnOperatorAnswerToChat fails", async () => {
    const { service } = createFailingService();
    uninstallBridge = installOperatorChatBridge({
      appendPassive: async () => undefined,
      deliverTurn: async (params) =>
        await service.deliver({
          sessionKey: params.sessionKey,
          idempotencyKey: params.idempotencyKey,
          steerMode: params.steerMode,
          input: operatorRequestTurnInput(params.input),
        }),
      chatTitle: () => "Release thread",
    });

    const typedAnswer = "Use eu-west first.\nThen verify latency.";
    const answered = makeRequest({
      id: "req_203",
      question: "Which region should run first?",
      status: "answered",
      answer: typedAnswer,
      answeredAt: "2026-12-25T10:00:00.000Z",
      answeredVia: "in-app",
    });
    const handed = await returnOperatorAnswerToChat(answered.source, answered, { answeredAsOperator: true });
    expect(handed.handled).toBe(true);

    await exhaustRetries(service);

    const notice = mocks.appendSystemEntryInSessionLane.mock.calls[0]?.[0];
    expect(notice).toMatchObject({
      type: "session-input-failed",
      data: { inboxKind: "answer", cardOnly: true },
    });
    expect(notice?.text).toContain("Which region should run first?");
    expect(notice?.text).toContain("didn't reach the agent");
    expect(notice?.text).toContain(typedAnswer);
  });

  it("classifies a pre-upgrade answered row without questionText/answerText without parsing English text", async () => {
    const { service } = createFailingService();
    await service.deliver({
      sessionKey: "agent:main:work",
      idempotencyKey: "legacy-answered-row",
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: "operator-request",
        text: "The operator answered your question.\nQuestion: Old question\nAnswer: Yes",
        data: {
          source: "operator-request",
          event: "answered",
          requestId: "req_legacy",
          kind: "ask",
          fromLabel: "work",
          uiMessage: "The operator answered in the Arc app",
        },
      },
    });

    await exhaustRetries(service);

    const notice = mocks.appendSystemEntryInSessionLane.mock.calls[0]?.[0];
    expect(notice).toMatchObject({
      type: "session-input-failed",
      data: { inboxKind: "answer", cardOnly: true },
    });
    expect(notice?.text).toContain("didn't reach the agent");
  });

  it("leaves non-Inbox failure notices unchanged without inboxKind or cardOnly", async () => {
    const { service } = createFailingService();
    await service.deliver({
      sessionKey: "agent:main:work",
      idempotencyKey: "timer-row-1",
      input: {
        kind: "system",
        type: "timer-callback",
        text: "Timer fired.",
        data: { source: "timer", setBy: "agent" },
      },
    });

    await exhaustRetries(service);

    expect(mocks.appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);
    const notice = mocks.appendSystemEntryInSessionLane.mock.calls[0]?.[0];
    expect(notice).toMatchObject({
      type: "session-input-failed",
      text: "An automatic update could not be processed and was skipped so later updates can continue.",
    });
    expect(notice?.data).not.toHaveProperty("inboxKind");
    expect(notice?.data).not.toHaveProperty("cardOnly");
  });

  it("keeps Inbox failure notices owner-only across history readers, live broadcasts, model context, and shared copies", async () => {
    const { service } = createFailingService();
    uninstallBridge = installOperatorChatBridge({
      appendPassive: async () => undefined,
      deliverTurn: async (params) =>
        await service.deliver({
          sessionKey: params.sessionKey,
          idempotencyKey: params.idempotencyKey,
          steerMode: params.steerMode,
          input: operatorRequestTurnInput(params.input),
        }),
      chatTitle: () => "Release thread",
    });

    const privateWords = "Private approval note: keep the vendor quote under 12k.";
    await deliverInboxReplyTurn({
      request: makeRequest(),
      targetSessionKey: "agent:main:work",
      text: privateWords,
      via: "in-app",
      idempotencyKey: "inbox-reply-privacy-1",
      repliedAsOperator: true,
    });
    await exhaustRetries(service);

    const notice = mocks.appendSystemEntryInSessionLane.mock.calls[0]?.[0];
    if (!notice) {
      throw new Error("expected failure notice");
    }

    const transcriptRow = buildSystemEntryMessage({
      type: notice.type,
      text: notice.text,
      severity: notice.severity,
      data: notice.data,
      idempotencyKey: notice.idempotencyKey,
      now: START,
    });

    // Owner sees it in history and receives its live card-only broadcast.
    const ownerClient = makeClient("operator", [ADMIN_SCOPE]);
    expect(isOwnerVisibilityClient(ownerClient)).toBe(true);
    expect(filterMessagesForClient([transcriptRow], ownerClient)).toHaveLength(1);
    expect(isCardOnlyBroadcastEvent("session.message", { message: transcriptRow })).toBe(true);

    // Non-owner clients (paired non-admin device, platform caller, non-owner API key, node) never see it.
    const nonOwners: GatewayClient[] = [
      makeClient("operator", ["operator.read"]),
      makeClient("operator", [ADMIN_SCOPE], {
        platformCaller: {
          actor: "product:fold",
          expiresAtMs: () => START + 60_000,
          checkMethod: async () => ({ ok: true as const }),
          end: () => {},
        },
      }),
      makeClient("operator", [ADMIN_SCOPE], {
        apiKeyCaller: {
          keyId: "ak_test",
          contactId: "c_test",
          displayName: "Test Key",
          scopes: ["mcp.read"],
          allowedMethods: new Set<string>(),
        },
      }),
      makeClient("node", []),
    ];
    for (const nonOwner of nonOwners) {
      expect(isOwnerVisibilityClient(nonOwner)).toBe(false);
      expect(filterMessagesForClient([transcriptRow], nonOwner)).toEqual([]);
    }
    expect(filterTranscriptMessagesForNonOwner([transcriptRow])).toEqual([]);

    // Sandboxed agent readers and read-only shared snapshots drop it completely.
    expect(historyForSandboxedReader([transcriptRow], (t) => t)).toEqual([]);
    const readonly = buildReadonlyItems(
      [transcriptRow],
      { agentMessages: "show", agentName: "Assistant" },
      { mask: (t) => t, agentNameOf: (id) => id },
    );
    expect(readonly.items).toEqual([]);

    // Omitted from model context (never enters Anthropic system role) and search memory.
    expect(prepareSystemMessagesForModel([transcriptRow])).toEqual([]);
    expect(systemEntryMemoryPolicy("session-input-failed")).toBe("omit");
  });
});
