// Which no-answer card still has a waiting message, read from rows as the page converts them. A button that comes back
// after a press must not stand above a newer message (T-1224).

import { describe, expect, it } from "vitest";
import { findWaitingCard } from "@/components/assistant-ui/thread/waiting-card";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

type Row = Record<string, unknown>;
const system = (type: string, data: Row = {}): Row => ({
  role: "user",
  content: "[system] Something happened.",
  provenance: { kind: "internal_system" },
  playerOneSystem: { type, severity: "warn", data },
});
const CARD = system("rate-limit", {
  modelFailure: {
    reason: "rate_limit",
    title: "Limit reached",
    message: "Limit reached.",
    action: { label: "Review providers", path: "/admin/accounts" },
    attempts: [],
    noAnswer: { accounts: [{ provider: "OpenAI", reason: "usage_limit" }], mayHaveActed: false, ownMessage: true },
  },
});
const MESSAGE: Row = { role: "user", content: "Is the studio open?" };
const REPLY: Row = { role: "assistant", content: [{ type: "text", text: "It is." }], stopReason: "stop" };
const marker = (kind: string, more: Row = {}): Row => ({ role: "system", content: "", __playerOne: { kind, ...more } });

/** The rows as the thread holds them; row n has the entry id `row-n`. */
const waiting = (...rows: Row[]) =>
  findWaitingCard(
    convertToThreadMessages(
      mapRawChatMessages(
        rows.map((row, index) => ({
          ...row,
          timestamp: 1_700_000_000_000 + index * 1_000,
          __playerOne: { id: `row-${index + 1}`, seq: index + 1, ...(row.__playerOne as Row | undefined) },
        })),
      ),
    ),
  );

describe("the no-answer card whose message still waits", () => {
  it("is the last thing in the chat, under the message or on its own", () => {
    expect(waiting(MESSAGE, CARD)).toBe("row-2");
    expect(waiting(CARD)).toBe("row-1");
  });

  it("still waits below a model switch, an effort switch and a restart", () => {
    const switched = marker("model_change", { provider: "openai", modelId: "sample-2" });
    const effort = marker("thinking_level_change", { thinkingLevel: "high" });
    expect(waiting(MESSAGE, CARD, switched, effort)).toBe("row-2");
    expect(waiting(MESSAGE, CARD, system("gateway-restart"))).toBe("row-2");
  });

  it("is none once somebody wrote, a reply came or the chat was summarized", () => {
    expect(waiting(MESSAGE, CARD, { ...MESSAGE, content: "Hello?" })).toBeNull();
    expect(waiting(MESSAGE, CARD, REPLY)).toBeNull();
    expect(waiting(MESSAGE, CARD, marker("compaction"))).toBeNull();
    expect(waiting(MESSAGE, REPLY)).toBeNull();
    expect(waiting()).toBeNull();
  });

  it("is the newer of two", () => {
    expect(waiting(MESSAGE, CARD, CARD)).toBe("row-3");
  });
});
