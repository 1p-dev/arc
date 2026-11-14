import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `chat.appendMessage` with `startTurn` false stamps the idempotency key on the
 * entry it writes. Until #132 it never read it back, so a client that retried a
 * send -- a reconnect replaying its outbox, a double-fired button -- got the
 * message appended twice.
 *
 * The transcript here is a REAL file in a temp dir: the duplicate check reads
 * it, so doubling the reader would prove nothing. Only the session resolver,
 * the index and the event publisher are doubled, and `appendTranscriptMessage`
 * is the real writer pointed at that file.
 */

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

const SESSION = "agent:ada:main";

type Response = { ok: boolean; payload?: any };

const logGateway = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

let directory = "";
let transcriptPath = "";

async function append(params: Record<string, unknown>): Promise<Response> {
  const handler = (chatAppendHandlers as Record<string, any>)["chat.appendMessage"];
  let response: Response | undefined;
  await handler({
    params,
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

function transcriptRows(): Array<Record<string, any>> {
  return fs
    .readFileSync(transcriptPath, "utf-8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "chat-append-idempotency-"));
  transcriptPath = path.join(directory, "sid-1.jsonl");
  fs.writeFileSync(transcriptPath, "", "utf-8");
  mocks.ensureAppendableSession.mockResolvedValue({
    agentId: "ada",
    sessionId: "sid-1",
    filePath: transcriptPath,
    created: false,
    playerOneSessionVersion: 4,
  });
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe("chat.appendMessage answers a repeated idempotency key from the first append", () => {
  it("appends once for two calls with the same key, and answers the first entry id", async () => {
    const first = await append({ sessionKey: SESSION, message: "hello", idempotencyKey: "k-1" });
    const second = await append({ sessionKey: SESSION, message: "hello", idempotencyKey: "k-1" });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(typeof first.payload.messageId).toBe("string");
    expect(second.payload.messageId).toBe(first.payload.messageId);
    expect(second.payload.sessionId).toBe("sid-1");

    const messages = transcriptRows().filter((row) => row.type === "message");
    expect(messages).toHaveLength(1);
    expect(messages[0].message.idempotencyKey).toBe("k-1");
  });

  it("does not index or announce the repeat", async () => {
    await append({ sessionKey: SESSION, message: "hello", idempotencyKey: "k-1" });
    mocks.sessionIndexOnStart.mockClear();
    mocks.sessionIndexOnMessage.mockClear();
    mocks.emitSessionIndexUpdated.mockClear();

    await append({ sessionKey: SESSION, message: "hello", idempotencyKey: "k-1" });

    expect(mocks.sessionIndexOnStart).not.toHaveBeenCalled();
    expect(mocks.sessionIndexOnMessage).not.toHaveBeenCalled();
    expect(mocks.emitSessionIndexUpdated).not.toHaveBeenCalled();
  });

  // The control: the same fixture, one key changed, and the second append lands.
  // Without it "nothing was written" could be a transcript nothing can write to.
  it("appends a second time for a different key", async () => {
    const first = await append({ sessionKey: SESSION, message: "hello", idempotencyKey: "k-1" });
    const second = await append({ sessionKey: SESSION, message: "hello again", idempotencyKey: "k-2" });

    expect(second.payload.messageId).not.toBe(first.payload.messageId);
    const messages = transcriptRows().filter((row) => row.type === "message");
    expect(messages).toHaveLength(2);
    expect(messages.map((row) => row.message.idempotencyKey)).toEqual(["k-1", "k-2"]);
  });

  it("appends every time when no key is given, which is what an unkeyed caller asks for", async () => {
    await append({ sessionKey: SESSION, message: "hello" });
    await append({ sessionKey: SESSION, message: "hello" });

    expect(transcriptRows().filter((row) => row.type === "message")).toHaveLength(2);
  });

  it("keys an assistant append the same way", async () => {
    const first = await append({ sessionKey: SESSION, message: "hi", role: "assistant", idempotencyKey: "k-a" });
    const second = await append({ sessionKey: SESSION, message: "hi", role: "assistant", idempotencyKey: "k-a" });

    expect(second.payload.messageId).toBe(first.payload.messageId);
    expect(transcriptRows().filter((row) => row.type === "message")).toHaveLength(1);
  });
});
