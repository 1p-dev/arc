import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext, GatewayRequestHandler, RespondFn } from "./types.js";

/**
 * 0.3.197 shakedown, N7. `{"key":"agent:general:dashboard:"}` -- the shape of a
 * session key with the uuid gone -- was accepted by `sessions.patch` with
 * `ok:true` and CREATED an entry, and `session_index.pin` on the same string
 * took the pinned count from 23 to 24. A key with no id must not address a row,
 * and must certainly not make one.
 *
 * Every case here carries its control: the same call with a well-formed key
 * DOES reach the store, so "nothing was written" is a reading and not an
 * accident of a doubled store that never writes anything.
 */

const store = vi.hoisted(() => ({
  sessionIndexSetPinned: vi.fn(),
  sessionIndexSetArchived: vi.fn(),
  sessionIndexSetArchivedMany: vi.fn((keys: string[]) => keys),
  sessionIndexMarkRead: vi.fn(),
  sessionIndexGet: vi.fn(() => undefined),
}));

vi.mock("../../chat-catalog/session-index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionIndexSetPinned: store.sessionIndexSetPinned,
  sessionIndexSetArchived: store.sessionIndexSetArchived,
  sessionIndexSetArchivedMany: store.sessionIndexSetArchivedMany,
  sessionIndexMarkRead: store.sessionIndexMarkRead,
  sessionIndexGet: store.sessionIndexGet,
}));

vi.mock("../../infra/domain-events/publishers.js", () => ({
  emitSessionIndexRead: vi.fn(),
  emitSessionIndexReadScope: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
}));

const { sessionIndexHandlers } = await import("./session-index.js");
const { sessionsHandlers } = await import("./sessions.js");

/** The shakedown's own string: the shape is right, the id is gone. */
const NO_ID = "agent:general:dashboard:";
const GOOD = "agent:general:dashboard:07cdf482-1874-414d-b894-9d999809077f";

type Response = { ok: boolean; payload: unknown; error?: unknown };

async function callIndex(method: string, params: Record<string, unknown>): Promise<Response> {
  let response: Response | undefined;
  const handler = (sessionIndexHandlers as Record<string, (request: unknown) => Promise<void>>)[method];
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

async function callSessions(method: string, params: Record<string, unknown>): Promise<Response> {
  let response: Response | undefined;
  const handler = (sessionsHandlers as Record<string, GatewayRequestHandler>)[method];
  await handler({
    req: { id: "session-key-malformed-test" } as never,
    params,
    respond: ((ok: boolean, payload: unknown, error: unknown) => {
      response = { ok, payload, error };
    }) as unknown as RespondFn,
    context: {} as GatewayRequestContext,
    client: null,
    isWebchatConnect: () => false,
  });
  if (!response) {
    throw new Error(`${method} answered nothing`);
  }
  return response;
}

beforeEach(() => {
  vi.clearAllMocks();
  store.sessionIndexSetArchivedMany.mockImplementation((keys: string[]) => keys);
});

describe("session_index.* with a key that has no id", () => {
  it("refuses pin, names the field and the shape, and writes nothing", async () => {
    const response = await callIndex("session_index.pin", { sessionKey: NO_ID });

    expect(response.ok).toBe(false);
    expect(response.payload).toMatchObject({ error: "invalid_request" });
    expect(String((response.payload as { message: string }).message)).toContain("sessionKey");
    expect(String((response.payload as { message: string }).message)).toContain("every segment must be non-empty");
    expect(store.sessionIndexSetPinned).not.toHaveBeenCalled();
  });

  it("CONTROL: the same call with a well-formed key does write", async () => {
    const response = await callIndex("session_index.pin", { sessionKey: GOOD });

    expect(response.ok).toBe(true);
    expect(store.sessionIndexSetPinned).toHaveBeenCalledWith(GOOD, true, undefined);
  });

  it("keeps the missing-key answer callers already parse", async () => {
    const response = await callIndex("session_index.pin", {});

    expect(response.ok).toBe(false);
    // Byte-identical to before: "you sent nothing" is not the same answer as
    // "you sent something that is not a session key".
    expect(response.payload).toEqual({ error: "missing sessionKey", message: "sessionKey is required." });
    expect(store.sessionIndexSetPinned).not.toHaveBeenCalled();
  });

  it.each(["session_index.unpin", "session_index.archive", "session_index.unarchive", "session_index.markRead"])(
    "refuses %s the same way",
    async (method) => {
      const response = await callIndex(method, { sessionKey: NO_ID });

      expect(response.ok).toBe(false);
      expect(response.payload).toMatchObject({ error: "invalid_request" });
      expect(store.sessionIndexSetPinned).not.toHaveBeenCalled();
      expect(store.sessionIndexSetArchived).not.toHaveBeenCalled();
      expect(store.sessionIndexMarkRead).not.toHaveBeenCalled();
    },
  );

  it("refuses a whitespace-only id, which trims to the same thing", async () => {
    const response = await callIndex("session_index.pin", { sessionKey: "agent:general:dashboard:   " });

    expect(response.ok).toBe(false);
    expect(response.payload).toMatchObject({ error: "invalid_request" });
    expect(store.sessionIndexSetPinned).not.toHaveBeenCalled();
  });
});

describe("a bulk session_index verb with one malformed key", () => {
  it("refuses the whole call rather than archiving the rest", async () => {
    const response = await callIndex("session_index.archiveMany", { sessionKeys: [GOOD, NO_ID] });

    expect(response.ok).toBe(false);
    expect(response.payload).toMatchObject({ error: "invalid_request", sessionKeys: [NO_ID] });
    // Not "archived one of the two and said ok": the caller named a session
    // that cannot be addressed, so nothing moved.
    expect(store.sessionIndexSetArchivedMany).not.toHaveBeenCalled();
  });

  it("CONTROL: the same batch without the malformed key archives", async () => {
    const response = await callIndex("session_index.archiveMany", { sessionKeys: [GOOD] });

    expect(response.ok).toBe(true);
    expect(store.sessionIndexSetArchivedMany).toHaveBeenCalledWith([GOOD], true);
  });
});

describe("sessions.* with a key that has no id", () => {
  it("refuses with invalid_request before any session lookup, naming the field", async () => {
    const response = await callSessions("sessions.modelCopy.list", { key: NO_ID });

    expect(response.ok).toBe(false);
    expect(response.error).toMatchObject({ code: "INVALID_REQUEST" });
    const message = String((response.error as { message: string }).message);
    expect(message).toContain("key");
    expect(message).toContain("every segment must be non-empty");
    // Not "session not found", which is what a malformed key used to look like.
    expect(message).not.toContain("session not found");
  });

  it("names sessionKey when that is the field the caller sent", async () => {
    const response = await callSessions("sessions.modelCopy.list", { sessionKey: NO_ID });

    expect(response.ok).toBe(false);
    expect(String((response.error as { message: string }).message)).toContain("sessionKey");
  });

  it("leaves the missing-key refusal where it already was", async () => {
    const response = await callSessions("sessions.modelCopy.list", {});

    expect(response.ok).toBe(false);
    // This method's params schema refuses an absent key before the handler
    // runs, and the shape gate does not move that: only a key that IS supplied
    // and is malformed is new.
    expect(response.error).toMatchObject({ code: "INVALID_REQUEST" });
    expect(String((response.error as { message: string }).message)).toContain("required property 'key'");
  });

  it("CONTROL: a well-formed key gets past the shape gate and fails on the session instead", async () => {
    const response = await callSessions("sessions.modelCopy.list", { key: GOOD });

    expect(response.ok).toBe(false);
    // The shape gate let it through; this refusal is about the session, which
    // is what proves the gate is a shape check and not a blanket refusal.
    expect(String((response.error as { message: string }).message)).toContain("session not found");
  });
});
