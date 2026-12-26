import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as transcriptFile from "../../sessions/transcript-file.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * `sessions.get` answers with a chat's last messages, and reads its transcript
 * in pieces: a long chat's read in one go would hold every other request.
 */

const { sessionsHandlers } = await import("./sessions.js");
const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } = await import("../../chat-catalog/store.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { loadSessionEntry, resolveSessionTranscriptCandidates } = await import("../session-utils.js");

const CHAT = "agent:main:aa:chat";

let env: ReturnType<typeof createA2aTestEnvironment>;

type Answer = { ok: boolean; payload?: { messages?: Array<{ content?: unknown }> } };

async function call(method: "sessions.create" | "sessions.get", params: Record<string, unknown>): Promise<Answer> {
  let answer: Answer | undefined;
  await sessionsHandlers[method]({
    params,
    respond: ((ok: boolean, payload?: Answer["payload"]) => {
      answer = { ok, payload };
    }) as never,
    req: { type: "req", id: "1", method },
    client: { connect: { role: "operator", scopes: ["operator.write"] } } as never,
    isWebchatConnect: () => false,
    context: {
      broadcastToConnIds: vi.fn(),
      getSessionEventSubscriberConnIds: () => new Set<string>(),
      loadGatewayModelCatalog: async () => [],
      logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    } as unknown as GatewayRequestContext,
  });
  if (!answer) {
    throw new Error(`${method} did not answer`);
  }
  return answer;
}

/** Makes the chat and gives it a transcript of `count` messages, `message 1` first. */
async function createChatWithMessages(count: number): Promise<void> {
  expect((await call("sessions.create", { key: CHAT, agentId: "main" })).ok).toBe(true);
  const { entry, storePath } = loadSessionEntry(CHAT);
  if (!entry?.sessionId) {
    throw new Error("the chat has no session id");
  }
  const [file] = resolveSessionTranscriptCandidates(entry.sessionId, storePath, entry.sessionFile);
  if (!file) {
    throw new Error("the chat has no transcript path");
  }
  const lines = [
    { type: "session", version: 1, id: entry.sessionId },
    ...Array.from({ length: count }, (_, index) => ({
      type: "message",
      id: `entry-${index + 1}`,
      message: { role: "user", content: `message ${index + 1}` },
    })),
  ];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf-8");
}

const contents = (answer: Answer) => answer.payload?.messages?.map((message) => message.content);

beforeEach(() => {
  env = createA2aTestEnvironment("sessions-get-");
  env.writeAgentsConfig([{ id: "main", default: true }]);
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
});

afterEach(() => {
  vi.restoreAllMocks();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
});

describe("sessions.get", () => {
  it("answers with the last messages asked for, without reading the transcript in one go", async () => {
    await createChatWithMessages(500);
    const oneGoSync = vi.spyOn(transcriptFile, "readTranscriptFileSync");
    const oneGo = vi.spyOn(transcriptFile, "readTranscriptFile");

    const answer = await call("sessions.get", { key: CHAT, limit: 3 });

    expect(answer.ok).toBe(true);
    expect(contents(answer)).toEqual(["message 498", "message 499", "message 500"]);
    expect(oneGoSync).not.toHaveBeenCalled();
    expect(oneGo).not.toHaveBeenCalled();
  });

  it("answers with the last 200 when no limit is given, and with all of a shorter chat", async () => {
    await createChatWithMessages(500);

    const last = contents(await call("sessions.get", { key: CHAT }));
    expect(last).toHaveLength(200);
    expect(last?.[0]).toBe("message 301");

    expect(contents(await call("sessions.get", { key: CHAT, limit: 1_000 }))).toHaveLength(500);
  });
});
