import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sessionIndexOnStart } from "../chat-catalog/session-index.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { indexTranscriptMessage } from "./session-index-message.js";

const CHAT = "agent:main:aa:chat";
const seen = vi.hoisted(() => ({
  lines: [] as unknown[],
  warnings: [] as string[],
  read: (): unknown => undefined,
}));

// What a client finds that reads the row again as soon as it hears of the change.
vi.mock("../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexUpdated: (_key: string, payload: { action?: string }) => {
    if (payload.action === "message") {
      seen.lines.push(seen.read());
    }
  },
}));

function write(message: Record<string, unknown>): void {
  indexTranscriptMessage({
    sessionKey: CHAT,
    agentId: "main",
    message,
    // Kept, not thrown: the chat's title is saved later, and its warning may come once the test is over.
    logger: { warn: (text) => seen.warnings.push(text) },
    source: "test",
  });
}

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
  setOrchestrationDbPathForTests(":memory:");
  seen.lines = [];
  seen.warnings = [];
  seen.read = () =>
    (
      getPlayerOneDb().prepare("SELECT lastReply FROM session_index WHERE sessionKey = ?").get(CHAT) as {
        lastReply: unknown;
      }
    ).lastReply;
  sessionIndexOnStart({ sessionKey: CHAT, sessionId: "s1", agentId: "main" });
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
});

it("stores the agent's line before the change is announced, and a person's message leaves it", () => {
  write({ role: "user", content: [{ type: "text", text: "How far are you?" }] });
  write({ role: "assistant", provider: "test", model: "m", content: [{ type: "text", text: "**Done.** All of it." }] });
  write({ role: "user", content: [{ type: "text", text: "Thanks" }] });
  expect(seen.lines).toEqual([null, "Done. All of it.", "Done. All of it."]);
  expect(seen.warnings).toEqual([]);
});
