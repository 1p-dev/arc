import { describe, expect, it } from "vitest";
import { convertToThreadMessages, isExecResumeEntry, mapRawChatMessages } from "./message-converter";

// A command run with a yield ends the model's turn; the runtime's exec-event
// entry resumes it. The reply stays one card across that entry.

function raw(seq: number, record: Record<string, unknown>): Record<string, unknown> {
  return { ...record, timestamp: 1788720000000 + seq * 1000, __playerOne: { id: `row-${seq}`, seq } };
}

const rows = [
  raw(104, {
    role: "assistant",
    content: [
      { type: "text", text: "[*] Running the media-session query" },
      { type: "toolCall", id: "call-1", name: "exec", arguments: { command: "pwsh …", yieldMs: 10000 } },
    ],
    stopReason: "toolUse",
  }),
  raw(105, { role: "toolResult", toolCallId: "call-1", toolName: "exec", content: [{ type: "text", text: "Started on host.example.com (session tide-reef)." }] }),
  raw(106, { role: "assistant", content: [{ type: "text", text: "The metadata query is running again." }], stopReason: "stop" }),
  raw(107, {
    role: "user",
    content: "[system] Exec completed (tide-ree, code 0) :: NotFindBest",
    provenance: { kind: "internal_system" },
    playerOneSystem: { type: "exec-event", severity: "info", forwardToModel: true, rollupKey: "exec:tide-reef", data: { source: "exec", event: "completed" } },
  }),
  raw(108, { role: "assistant", content: [{ type: "text", text: "You are watching The Stanley Parable." }], stopReason: "stop" }),
];

type Raw = Parameters<typeof convertToThreadMessages>[0][number];

function assistant(seq: number, content: Raw["content"]): Raw {
  return { role: "assistant", content, createdAt: new Date(1788720000000 + seq * 1000), messageId: `row-${seq}`, transcriptSeqs: [seq] } as Raw;
}

const direct: Raw[] = [
  assistant(104, [
    { type: "text", text: "[*] Running the media-session query" },
    { type: "toolCall", id: "call-1", name: "exec", arguments: { command: "pwsh …", yieldMs: 10000 } },
  ]),
  { role: "toolResult", toolCallId: "call-1", toolName: "exec", content: [{ type: "text", text: "Started on host.example.com." }], createdAt: new Date(1788720105000), messageId: "row-105", transcriptSeqs: [105] } as Raw,
  assistant(106, [{ type: "text", text: "The metadata query is running again." }]),
  {
    role: "user",
    content: "[system] Exec completed (tide-ree, code 0) :: NotFindBest",
    createdAt: new Date(1788720107000),
    messageId: "row-107",
    transcriptSeqs: [107],
    system: { type: "exec-event", severity: "info", forwardToModel: true, rollupKey: "exec:tide-reef" },
  } as Raw,
  assistant(108, [{ type: "text", text: "You are watching The Stanley Parable." }]),
];

describe("a reply resumed after a yielded command", () => {
  it("maps the runtime's completion row as an exec-event entry", () => {
    const mapped = mapRawChatMessages(rows);
    expect(mapped.map(isExecResumeEntry)).toEqual([false, false, false, true, false]);
  });

  it("stays one card across the entry, with the resumed turn marked as a further message", () => {
    const thread = convertToThreadMessages(direct);
    expect(thread).toHaveLength(1);
    const [card] = thread;
    const parts = card?.content as Array<{ type: string; text?: string; messageStart?: true }>;
    expect(parts.map((part) => `${part.type}${part.messageStart ? "*" : ""}`)).toEqual([
      "text",
      "tool-call",
      "text*",
      "text*",
    ]);
    expect(parts[3]?.text).toBe("You are watching The Stanley Parable.");
    // The entry's seq is never a delete or rewind target of the card.
    const custom = card?.metadata?.custom as { transcriptSeqs?: number[] } | undefined;
    expect(custom?.transcriptSeqs).toEqual([104, 105, 106, 108]);
  });

  it("leaves any other system entry as the boundary it is", () => {
    const other = direct.map((row) =>
      row.messageId === "row-107" ? ({ ...row, system: { type: "gateway-restart", severity: "warn" } } as Raw) : row,
    );
    const thread = convertToThreadMessages(other);
    expect(thread.filter((message) => message.role === "assistant")).toHaveLength(2);
  });
});
