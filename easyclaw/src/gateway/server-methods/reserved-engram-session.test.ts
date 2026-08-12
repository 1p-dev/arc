import { describe, expect, it, vi } from "vitest";
import { handleGatewayRequest } from "../server-methods.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandler,
  GatewayRequestHandlers,
  RespondFn,
} from "./types.js";

const mocks = vi.hoisted(() => ({
  config: {
    agents: {
      list: [{ id: "main", default: true }, { id: "engram" }],
    },
  },
}));

vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => mocks.config,
  };
});

import { chatHandlers } from "./chat.js";
import {
  ENGRAM_SESSION_READ_ONLY_ERROR,
  rejectReservedEngramSessionMutation,
} from "./reserved-engram-session.js";
import { sessionsHandlers } from "./sessions.js";

const ENGRAM_KEY = "agent:engram:sleep:test-memory:queue-1";

async function invoke(handler: GatewayRequestHandler, params: Record<string, unknown>) {
  const respond = vi.fn();
  await handler({
    req: { id: "reserved-engram-session-test" } as never,
    params,
    respond: respond as unknown as RespondFn,
    context: {} as GatewayRequestContext,
    client: null,
    isWebchatConnect: () => false,
  });
  return respond;
}

async function invokePluginMethod(method: string, params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = vi.fn<GatewayRequestHandler>(({ respond: pluginRespond }) => {
    pluginRespond(true, { ok: true }, undefined);
  });
  await handleGatewayRequest({
    req: { id: "reserved-engram-plugin-method-test", method, params } as never,
    respond: respond as unknown as RespondFn,
    context: {} as GatewayRequestContext,
    client: null,
    isWebchatConnect: () => false,
    extraHandlers: { [method]: handler } as GatewayRequestHandlers,
  });
  return { handler, respond };
}

function expectReadOnlyRejection(respond: ReturnType<typeof vi.fn>) {
  expect(respond).toHaveBeenCalledTimes(1);
  expect(respond).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining({
      code: "INVALID_REQUEST",
      message: ENGRAM_SESSION_READ_ONLY_ERROR,
    }),
  );
}

describe("reserved Engram session mutation policy", () => {
  it("recognizes an Engram key without rejecting an ordinary session", () => {
    const respond = vi.fn() as unknown as RespondFn;
    expect(
      rejectReservedEngramSessionMutation({
        sessionKey: ENGRAM_KEY.toUpperCase(),
        config: mocks.config,
        respond,
      }),
    ).toBe(true);
    expect(
      rejectReservedEngramSessionMutation({
        sessionKey: "agent:main:main",
        config: mocks.config,
        respond,
      }),
    ).toBe(false);
  });

  it.each([
    ["chat.abort", chatHandlers["chat.abort"], { sessionKey: ENGRAM_KEY }],
    ["chat.inject", chatHandlers["chat.inject"], { sessionKey: ENGRAM_KEY, message: "note" }],
    ["sessions.abort", sessionsHandlers["sessions.abort"], { key: ENGRAM_KEY }],
    ["sessions.patch", sessionsHandlers["sessions.patch"], { key: ENGRAM_KEY, label: "x" }],
    [
      "sessions.title.set",
      sessionsHandlers["sessions.title.set"],
      { sessionKey: ENGRAM_KEY, title: "x" },
    ],
    [
      "sessions.repoint",
      sessionsHandlers["sessions.repoint"],
      { key: ENGRAM_KEY, sessionId: "replacement-session" },
    ],
    ["sessions.reset", sessionsHandlers["sessions.reset"], { key: ENGRAM_KEY }],
    ["sessions.delete", sessionsHandlers["sessions.delete"], { key: ENGRAM_KEY }],
    ["sessions.compact", sessionsHandlers["sessions.compact"], { key: ENGRAM_KEY }],
  ] as const)("blocks %s with the shared read-only error", async (_name, handler, params) => {
    expectReadOnlyRejection(await invoke(handler, params));
  });

  it.each([
    ["chat.appendMessage", { sessionKey: ENGRAM_KEY }],
    ["chat.deleteMessage", { sessionKey: ENGRAM_KEY }],
    ["chat.fork", { sourceSessionKey: ENGRAM_KEY }],
    ["chat.mode", { sessionKey: ENGRAM_KEY, action: "set" }],
    ["chat.rewind", { sessionKey: ENGRAM_KEY }],
    ["session_index.assignInitial", { sessionKey: ENGRAM_KEY }],
    ["session_index.archive", { sessionKey: ENGRAM_KEY }],
    ["session_index.archiveMany", { sessionKeys: ["agent:main:ordinary-chat", ENGRAM_KEY] }],
    ["session_index.delete", { sessionKey: ENGRAM_KEY }],
    ["session_index.pin", { sessionKey: ENGRAM_KEY }],
    ["session_index.purge", { sessionKey: ENGRAM_KEY }],
    ["session_index.restore", { sessionKey: ENGRAM_KEY }],
    ["session_index.setProject", { sessionKey: ENGRAM_KEY }],
    [
      "session_index.setProjects",
      { sessionKeys: ["agent:main:ordinary-chat", ENGRAM_KEY], projectId: "destination" },
    ],
    ["sessions.title.set", { sessionKey: ENGRAM_KEY }],
    ["session_index.unpin", { sessionKey: ENGRAM_KEY }],
    ["session_index.unarchive", { sessionKey: ENGRAM_KEY }],
    ["trash.cleanupAbsent", { type: "chat", key: ENGRAM_KEY }],
    ["trash.move", { type: "chat", key: ENGRAM_KEY }],
    ["trash.purge", { type: "chat", key: ENGRAM_KEY }],
    ["trash.restore", { type: "chat", key: ENGRAM_KEY }],
  ] as const)("blocks plugin mutation %s before dispatch", async (method, params) => {
    const result = await invokePluginMethod(method, params);
    expectReadOnlyRejection(result.respond);
    expect(result.handler).not.toHaveBeenCalled();
  });

  it("allows read-only plugin methods for an Engram session", async () => {
    const result = await invokePluginMethod("chat.mode", {
      sessionKey: ENGRAM_KEY,
      action: "get",
    });
    expect(result.handler).toHaveBeenCalledTimes(1);
    expect(result.respond).toHaveBeenCalledWith(true, { ok: true }, undefined, undefined);
  });

  it("blocks chat.appendMessage for an unregistered agent before plugin dispatch", async () => {
    const result = await invokePluginMethod("chat.appendMessage", {
      sessionKey: "agent:ghost:subagent:stale",
      message: "do not append",
    });

    expect(result.respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: 'chat.appendMessage unknown agent id "ghost"' }),
    );
    expect(result.handler).not.toHaveBeenCalled();
  });

  it.each([
    ["bare", "ghost", 'chat.appendMessage unknown agent id "ghost"'],
    ["malformed scoped", "agent:ghost", "chat.appendMessage noncanonical session key"],
    ["bare Engram", "engram", ENGRAM_SESSION_READ_ONLY_ERROR],
    ["unsafe ACP", "agent:../../:acp:x", "chat.appendMessage invalid session agent id"],
  ])(
    "blocks %s chat.appendMessage identity before plugin dispatch",
    async (_case, sessionKey, message) => {
      const result = await invokePluginMethod("chat.appendMessage", {
        sessionKey,
        message: "do not append",
      });

      expect(result.respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ message }),
      );
      expect(result.handler).not.toHaveBeenCalled();
    },
  );
});
