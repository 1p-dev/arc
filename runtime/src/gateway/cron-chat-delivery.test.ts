import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A scheduled task's answer posted into its chat through the REAL session lane,
 * write lock and transcript writer, on a real transcript file. The doubles are
 * at the edges a unit test has no store for: the session entry, the chat
 * catalogue row and the Trash.
 */

const doubles = vi.hoisted(() => ({
  loadSessionEntry: vi.fn(),
  sessionIndexGet: vi.fn(),
  isChatGenerationTrashed: vi.fn(),
  indexTranscriptMessage: vi.fn(),
}));

vi.mock("./session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils.lookup.js")>()),
  loadSessionEntry: doubles.loadSessionEntry,
}));
vi.mock("../chat-catalog/session-index.js", () => ({ sessionIndexGet: doubles.sessionIndexGet }));
vi.mock("../trash/store.js", () => ({ isChatGenerationTrashed: doubles.isChatGenerationTrashed }));
vi.mock("../sessions/session-index-message.js", () => ({ indexTranscriptMessage: doubles.indexTranscriptMessage }));

import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { createSessionTranscriptHeader } from "../config/sessions.js";
import type { CronChatPost } from "../cron/chat-delivery.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { postCronResultToChat, readCronDeliveryChat } from "./cron-chat-delivery.js";

const CHAT_KEY = "agent:main:aa:chat-1";
const SESSION_ID = "session-chat-1";

let home: string;
let transcriptPath: string;

function post(overrides: Partial<CronChatPost> = {}): CronChatPost {
  return {
    text: "Three things need you today.",
    marker: { jobId: "job-1", jobName: "Morning triage", runAtMs: 1_700_000_000_000, status: "ok" },
    idempotencyKey: "cron:job-1:chat:1700000000000",
    ...overrides,
  };
}

function messages(): Array<Record<string, unknown>> {
  return fs
    .readFileSync(transcriptPath, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { type?: string; message?: Record<string, unknown> })
    .filter((row) => row.type === "message" && row.message)
    .map((row) => row.message as Record<string, unknown>);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cron-chat-post-"));
  transcriptPath = path.join(home, `${SESSION_ID}.jsonl`);
  fs.writeFileSync(transcriptPath, `${JSON.stringify(createSessionTranscriptHeader({ sessionId: SESSION_ID }))}\n`);
  doubles.loadSessionEntry.mockImplementation((key: string) => ({
    cfg: {},
    storePath: path.join(home, "sessions.json"),
    entry: key.toLowerCase() === CHAT_KEY ? { sessionId: SESSION_ID, sessionFile: transcriptPath } : undefined,
    canonicalKey: key.toLowerCase(),
  }));
  doubles.sessionIndexGet.mockImplementation((key: string) =>
    key === CHAT_KEY ? { sessionKey: key, chatKind: "chat", deletedAt: null } : null,
  );
  doubles.isChatGenerationTrashed.mockReturnValue(false);
});

afterEach(() => {
  vi.clearAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("readCronDeliveryChat", () => {
  it("takes a person's web chat by any spelling of its key", () => {
    expect(readCronDeliveryChat("agent:main:AA:chat-1")).toEqual({ state: "ok", sessionKey: CHAT_KEY });
  });

  it("does not take a helper's chat, a channel conversation, a chat in the Trash or one that is gone", () => {
    doubles.sessionIndexGet.mockReturnValueOnce({ sessionKey: CHAT_KEY, chatKind: "helper", deletedAt: null });
    expect(readCronDeliveryChat(CHAT_KEY).state).toBe("not-a-chat");

    const dm = "agent:main:telegram:direct:12345";
    doubles.loadSessionEntry.mockReturnValueOnce({ entry: { sessionId: "s-dm" }, canonicalKey: dm });
    doubles.sessionIndexGet.mockReturnValueOnce({ sessionKey: dm, chatKind: "chat", deletedAt: null });
    expect(readCronDeliveryChat(dm).state).toBe("not-a-chat");

    doubles.isChatGenerationTrashed.mockReturnValueOnce(true);
    expect(readCronDeliveryChat(CHAT_KEY).state).toBe("trashed");

    expect(readCronDeliveryChat("agent:main:aa:gone").state).toBe("missing");
  });
});

describe("postCronResultToChat", () => {
  it("writes the answer as the agent's row, marked with the task, and nothing that starts a turn", async () => {
    expect(postCronResultToChat({ sessionKey: CHAT_KEY, post: post() })).toEqual({ status: "posted" });

    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    const [row] = messages();
    expect(row).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Three things need you today." }],
      model: "gateway-injected",
      playerOneScheduledTask: { jobId: "job-1", jobName: "Morning triage", status: "ok" },
    });
    // An assistant row and no input: nothing for a run to answer, so no turn.
    expect(messages().some((message) => message.role === "user")).toBe(false);
    expect(row.playerOneSystem).toBeUndefined();
    // The chat shows it as its latest message, and as unread when nobody is reading.
    expect(doubles.indexTranscriptMessage).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: CHAT_KEY, message: expect.objectContaining({ role: "assistant" }) }),
    );
  });

  it("waits behind the turn the chat is running instead of joining it", async () => {
    let endTurn: () => void = () => {};
    const turn = enqueueCommandInLane(
      resolveSessionLane(CHAT_KEY),
      () => new Promise<void>((resolve) => (endTurn = resolve)),
    );

    postCronResultToChat({ sessionKey: CHAT_KEY, post: post() });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(messages()).toHaveLength(0);

    endTurn();
    await turn;
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
  });

  it("posts one row per run however often the same run is posted", async () => {
    postCronResultToChat({ sessionKey: CHAT_KEY, post: post() });
    postCronResultToChat({ sessionKey: CHAT_KEY, post: post() });

    await vi.waitFor(() => expect(doubles.indexTranscriptMessage).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(messages()).toHaveLength(1);
  });

  it("does not post into a chat in the Trash, and says why", async () => {
    doubles.isChatGenerationTrashed.mockReturnValue(true);

    expect(postCronResultToChat({ sessionKey: CHAT_KEY, post: post() })).toEqual({
      status: "not-posted",
      reason: "not posted: the chat it posts into is in the Trash",
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(messages()).toHaveLength(0);
  });

  it("leaves a chat trashed while the post waited for its turn", async () => {
    let endTurn: () => void = () => {};
    const turn = enqueueCommandInLane(
      resolveSessionLane(CHAT_KEY),
      () => new Promise<void>((resolve) => (endTurn = resolve)),
    );
    expect(postCronResultToChat({ sessionKey: CHAT_KEY, post: post() }).status).toBe("posted");

    doubles.isChatGenerationTrashed.mockReturnValue(true);
    endTurn();
    await turn;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(messages()).toHaveLength(0);
  });
});
