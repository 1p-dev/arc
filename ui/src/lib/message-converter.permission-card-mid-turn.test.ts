import { describe, expect, it } from "vitest";
import { convertToThreadMessages } from "./message-converter";

type Raw = Parameters<typeof convertToThreadMessages>[0][number];

function assistant(seq: number, content: Raw["content"]): Raw {
  return {
    role: "assistant",
    content,
    createdAt: new Date(1788720000000 + seq * 1000),
    messageId: `row-${seq}`,
    transcriptSeqs: [seq],
  } as Raw;
}

describe("permission-request card written mid-turn before toolResult", () => {
  it("keeps the toolResult paired with its assistant toolCall when the permission card lands in between", () => {
    const messages: Raw[] = [
      assistant(10, [
        { type: "text", text: "Asking for approval now." },
        { type: "toolCall", id: "call-perm-1", name: "permission_request", arguments: { kind: "mode" } },
      ]),
      {
        role: "user",
        content: "[system] Nova asks to let Helper use Everything. The operator answers on the card.",
        createdAt: new Date(1788720011000),
        messageId: "row-11",
        transcriptSeqs: [11],
        system: {
          type: "permission-request",
          severity: "info",
          forwardToModel: true,
          rollupKey: "permission-request:req-1",
          data: {
            source: "permission-request",
            event: "requested",
            requestId: "req-1",
            question: "Nova asks to let Helper use Everything",
            asked: "let Helper use Everything",
            cardOnly: true,
          },
        },
      } as Raw,
      {
        role: "toolResult",
        toolCallId: "call-perm-1",
        toolName: "permission_request",
        content: [{ type: "text", text: "Waiting for the operator on the card." }],
        createdAt: new Date(1788720012000),
        messageId: "row-12",
        transcriptSeqs: [12],
      } as Raw,
      assistant(13, [{ type: "text", text: "I've put up the card." }]),
    ];

    const thread = convertToThreadMessages(messages);
    const firstAssistant = thread.find((row) => row.role === "assistant");
    expect(firstAssistant).toBeDefined();
    const parts = (firstAssistant?.content ?? []) as ReadonlyArray<{ type: string; toolCallId?: string; result?: unknown }>;
    const toolPart = parts.find((part) => part.type === "tool-call" && part.toolCallId === "call-perm-1");
    expect(toolPart).toBeDefined();
    expect(toolPart?.result).toBeDefined();
    expect(String(toolPart?.result)).toContain("Waiting for the operator on the card.");
  });
});
