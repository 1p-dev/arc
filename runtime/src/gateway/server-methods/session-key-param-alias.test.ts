import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The 0.3.201 shakedown's N10: two verbs, one call apart, naming the same
 * string two different ways, with the first telling you to switch.
 *
 * `session_index.delete` answers "sessionKey is required" to a call passing
 * `key`, while `trash.move` takes `key` -- and `session_index.delete`'s own
 * refusal text sends the caller straight to
 * `trash.move ... {type:"chat", key, sessionId}`. Both work; neither accepts
 * the other's spelling, so following the advice means also noticing the rename.
 *
 * Renaming either is a breaking change to a shipped RPC, so each verb keeps its
 * PRIMARY name and accepts the sibling's as an alias, read through one shared
 * function so they cannot drift apart again.
 *
 * The reserved-Engram guard is read here too, and that is the sharp part: a
 * guard that reads one name while its handler accepts two is a mutation that
 * walks straight past the read-only policy.
 */

const store = vi.hoisted(() => ({
  sessionIndexSetPinned: vi.fn(),
  sessionIndexSetArchived: vi.fn(),
  sessionIndexGet: vi.fn(() => undefined),
}));

vi.mock("../../chat-catalog/session-index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionIndexSetPinned: store.sessionIndexSetPinned,
  sessionIndexSetArchived: store.sessionIndexSetArchived,
  sessionIndexGet: store.sessionIndexGet,
}));

vi.mock("../../infra/domain-events/publishers.js", () => ({
  emitSessionIndexRead: vi.fn(),
  emitSessionIndexReadScope: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
}));

const trashStore = vi.hoisted(() => ({
  trashChatMoveTreeResult: vi.fn((_sessionKey: string, _items: unknown, _load: unknown) => ({
    items: [] as { sessionKey: string }[],
    alreadyAbsentKeys: [] as string[],
    alreadyAbsentItems: [] as unknown[],
  })),
}));

vi.mock("../../trash/chat-trash.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trashChatMoveTreeResult: trashStore.trashChatMoveTreeResult,
}));

const usageStore = vi.hoisted(() => ({
  getSessionContextUsage: vi.fn(async (_sessionKey: string) => undefined as unknown),
}));

vi.mock("../../sessions/context-usage.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSessionContextUsage: usageStore.getSessionContextUsage,
}));

const { sessionIndexHandlers } = await import("./session-index.js");
const { trashHandlers } = await import("./trash.js");
const { readSessionKeyParam } = await import("./session-key-param.js");
const { rejectReservedEngramGatewayMutation } = await import("./reserved-engram-session.js");

const KEY = "agent:general:dashboard:07cdf482-1874-414d-b894-9d999809077f";

type Response = { ok: boolean; payload: unknown };

async function call(
  handlers: Record<string, unknown>,
  method: string,
  params: Record<string, unknown>,
): Promise<Response> {
  let response: Response | undefined;
  const handler = handlers[method] as (request: unknown) => Promise<void>;
  await handler({
    params,
    respond: (ok: boolean, payload: unknown) => {
      response = { ok, payload };
    },
  } as never);
  if (!response) {
    throw new Error(`${method} answered nothing`);
  }
  return response;
}

const callIndex = (method: string, params: Record<string, unknown>): Promise<Response> =>
  call(sessionIndexHandlers as never, method, params);
const callTrash = (method: string, params: Record<string, unknown>): Promise<Response> =>
  call(trashHandlers as never, method, params);

beforeEach(() => {
  store.sessionIndexSetPinned.mockClear();
  store.sessionIndexSetArchived.mockClear();
  trashStore.trashChatMoveTreeResult.mockClear();
  usageStore.getSessionContextUsage.mockClear();
});

describe("the reader: one primary each, the sibling as the alias", () => {
  it("prefers the primary name and falls back to the alias", () => {
    expect(readSessionKeyParam({ sessionKey: "a", key: "b" }, "sessionKey")).toBe("a");
    expect(readSessionKeyParam({ sessionKey: "a", key: "b" }, "key")).toBe("b");
    expect(readSessionKeyParam({ key: "b" }, "sessionKey")).toBe("b");
    expect(readSessionKeyParam({ sessionKey: "a" }, "key")).toBe("a");
  });

  it("treats a blank primary as absent, so a real alias is still read", () => {
    expect(readSessionKeyParam({ sessionKey: "   ", key: "b" }, "sessionKey")).toBe("b");
  });

  it("takes the usable string over a wrong-typed sibling", () => {
    // A caller that sent a real key under one name and rubbish under the other
    // meant the real one.
    expect(readSessionKeyParam({ sessionKey: 42, key: "b" }, "sessionKey")).toBe("b");
    expect(readSessionKeyParam({ key: 42, sessionKey: "a" }, "key")).toBe("a");
  });

  it("hands back what was sent when neither name carries a usable key", () => {
    // So the refusal quotes the caller's own value instead of answering "you
    // sent nothing" to a call that sent something.
    expect(readSessionKeyParam({ sessionKey: 42 }, "sessionKey")).toBe(42);
    expect(readSessionKeyParam({ key: 42 }, "sessionKey")).toBe(42);
    expect(readSessionKeyParam({}, "sessionKey")).toBeUndefined();
    expect(readSessionKeyParam(undefined, "sessionKey")).toBeUndefined();
  });
});

describe("session_index.* accepts key, trash.* accepts sessionKey", () => {
  it("session_index.pin works under either name, and writes the same row", async () => {
    expect((await callIndex("session_index.pin", { sessionKey: KEY, pinned: true })).ok).toBe(true);
    expect((await callIndex("session_index.pin", { key: KEY, pinned: true })).ok).toBe(true);
    expect(store.sessionIndexSetPinned).toHaveBeenCalledTimes(2);
    const [first, second] = store.sessionIndexSetPinned.mock.calls;
    expect(first?.[0]).toBe(KEY);
    expect(second?.[0]).toBe(KEY);
  });

  it("session_index.delete answers its redirect under either name", async () => {
    // The verb the shakedown called. It refuses by design, but it must refuse
    // for its own reason and not for a parameter name.
    const withSessionKey = await callIndex("session_index.delete", { sessionKey: KEY });
    const withKey = await callIndex("session_index.delete", { key: KEY });

    expect(withSessionKey.ok).toBe(false);
    expect(withKey.ok).toBe(false);
    expect((withSessionKey.payload as { error?: string }).error).toBe("verified_trash_move_required");
    // The reading that fails today: `key` answered "missing sessionKey".
    expect(withKey.payload).toEqual(withSessionKey.payload);
    // And the redirect says which name each family uses, so a caller following
    // it is not sent looking for a parameter that does not exist.
    expect((withKey.payload as { message: string }).message).toContain("both verbs accept either");
  });

  it("trash.move works under either name, and addresses the same chat", async () => {
    expect((await callTrash("trash.move", { type: "chat", key: KEY, sessionId: "s-1" })).ok).toBe(true);
    expect((await callTrash("trash.move", { type: "chat", sessionKey: KEY, sessionId: "s-1" })).ok).toBe(true);
    expect(trashStore.trashChatMoveTreeResult).toHaveBeenCalledTimes(2);
    const [first, second] = trashStore.trashChatMoveTreeResult.mock.calls;
    expect(first?.[0]).toBe(KEY);
    expect(second?.[0]).toBe(KEY);
  });

  it("session_index.context_usage reads the key under either name, and still refuses without one", async () => {
    // The v0.3.202 battery's red. This verb kept the pre-alias call shape --
    // it handed the reader `params.sessionKey`, one field rather than the
    // request -- so the reader looked for a name on a string, found nothing,
    // and every call was answered "sessionKey is required", including the ones
    // that had supplied a perfectly good key under the PRIMARY name. The alias
    // is additive: the primary must keep working, so both spellings are pinned
    // here and the no-name control below stays byte-identical.
    usageStore.getSessionContextUsage.mockResolvedValue({ sessionKey: KEY, inputTokens: 120 });

    const withSessionKey = await callIndex("session_index.context_usage", { sessionKey: KEY });
    const withKey = await callIndex("session_index.context_usage", { key: KEY });

    expect(withSessionKey.ok).toBe(true);
    expect(withKey.ok).toBe(true);
    expect(usageStore.getSessionContextUsage.mock.calls.map(([key]) => key)).toEqual([KEY, KEY]);

    // A valid key the store does not know yet (unsaved chat) still reaches the
    // store and answers ok: true with empty zeroed usage rather than failing
    // not_found, matching session_index.get.
    usageStore.getSessionContextUsage.mockResolvedValue(undefined);
    const unknown = await callIndex("session_index.context_usage", { sessionKey: KEY });
    expect(unknown.ok).toBe(true);
    expect(unknown.payload).toMatchObject({
      sessionKey: KEY,
      model: null,
      contextWindow: null,
      contextWindowSource: "none",
      lastTurnPromptTokens: 0,
      inputTokens: 0,
      effective: 0,
      pct: null,
      bucket: "unknown",
      source: "none",
    });

    // The control: neither name, and the store is never asked.
    usageStore.getSessionContextUsage.mockClear();
    const missing = await callIndex("session_index.context_usage", {});
    expect(missing).toEqual({ ok: false, payload: { error: "sessionKey is required" } });
    expect(usageStore.getSessionContextUsage).not.toHaveBeenCalled();
  });

  it("still refuses when NEITHER name is present, byte-identically", async () => {
    // The control. Adding an alias must not turn a missing key into a silent
    // success, and the missing-key answers callers already parse are unchanged.
    const index = await callIndex("session_index.pin", { pinned: true });
    expect(index.ok).toBe(false);
    expect(index.payload).toEqual({ error: "missing sessionKey", message: "sessionKey is required." });
    expect(store.sessionIndexSetPinned).not.toHaveBeenCalled();

    const trash = await callTrash("trash.move", { type: "chat", sessionId: "s-1" });
    expect(trash.ok).toBe(false);
    expect(trash.payload).toEqual({ error: "missing key", message: "key is required." });
    expect(trashStore.trashChatMoveTreeResult).not.toHaveBeenCalled();
  });

  it("still refuses a malformed key under the alias, the way it does under the primary", async () => {
    // 0.3.197's N7 through the new door: a key with an empty segment does not
    // address a row, whichever name carried it.
    const response = await callIndex("session_index.pin", { key: "agent:general:dashboard:", pinned: true });
    expect(response.ok).toBe(false);
    expect((response.payload as { error?: string }).error).toBe("invalid_request");
    expect(store.sessionIndexSetPinned).not.toHaveBeenCalled();
  });
});

describe("the reserved-Engram read-only guard reads both names", () => {
  const config = { agents: { list: [{ id: "engram" }] } } as never;

  function guard(method: string, requestParams: Record<string, unknown>): boolean {
    return rejectReservedEngramGatewayMutation({
      method,
      requestParams,
      loadConfig: () => config,
      respond: (() => {}) as never,
    });
  }

  it("blocks an Engram session named by the primary AND by the alias", () => {
    // The alias is a new door into every mutation this guard covers. If it read
    // only the primary, `trash.move {sessionKey: <engram>}` would walk past a
    // policy that `trash.move {key: <engram>}` enforces.
    expect(guard("trash.move", { type: "chat", key: "agent:engram:main" })).toBe(true);
    expect(guard("trash.move", { type: "chat", sessionKey: "agent:engram:main" })).toBe(true);
    expect(guard("session_index.delete", { sessionKey: "agent:engram:main" })).toBe(true);
    expect(guard("session_index.delete", { key: "agent:engram:main" })).toBe(true);
  });

  it("lets an ordinary session through under either name", () => {
    expect(guard("trash.move", { type: "chat", key: KEY })).toBe(false);
    expect(guard("trash.move", { type: "chat", sessionKey: KEY })).toBe(false);
    expect(guard("session_index.delete", { sessionKey: KEY })).toBe(false);
    expect(guard("session_index.delete", { key: KEY })).toBe(false);
  });

  it("leaves chat.fork's sourceSessionKey alone, which has no alias", () => {
    expect(guard("chat.fork", { sourceSessionKey: "agent:engram:main" })).toBe(true);
    // `key` is not a name chat.fork ever took, and the alias must not invent it.
    expect(guard("chat.fork", { key: "agent:engram:main" })).toBe(false);
  });
});
