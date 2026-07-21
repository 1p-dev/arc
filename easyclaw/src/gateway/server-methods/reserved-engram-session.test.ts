import { describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext, GatewayRequestHandler, RespondFn } from "./types.js";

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
});
