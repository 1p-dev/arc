import { describe, expect, it } from "vitest";
import { findForeignInterruption } from "@/lib/interruption-row";
import type { RawChatMessage } from "@/lib/message-converter";

const row = (role: RawChatMessage["role"], content: RawChatMessage["content"], extra: Partial<RawChatMessage> = {}) =>
  ({ role, content, ...extra }) as RawChatMessage;
const reply = row("assistant", [{ type: "text", text: "No, not yet." }]);
const teammate = row("user", "Lyra: #209 merged.", { clientId: "teammate:toolu_1" });
const own = row("user", "my message", { clientId: "own-1" });
const isOwn = (clientId: string) => clientId === "own-1";

describe("findForeignInterruption", () => {
  it("finds a person's row this tab did not send, when it is the newest boundary", () => {
    const known = [row("user", "hi"), reply, teammate];
    expect(findForeignInterruption(known, [teammate], isOwn)).toBe(2);
    const noClientId = row("user", "from a channel");
    expect(findForeignInterruption([reply, noClientId], [noClientId], isOwn)).toBe(1);
  });

  it("leaves this tab's own sends to the acknowledgement path", () => {
    expect(findForeignInterruption([reply, own], [own], isOwn)).toBe(-1);
  });

  it("ignores tool results, system rows and assistant rows", () => {
    const toolResult = row("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]);
    const system = row("user", "[system] guidance", { system: { type: "team-chat-guidance" } as RawChatMessage["system"] });
    expect(findForeignInterruption([reply, toolResult, system], [toolResult, system, reply], isOwn)).toBe(-1);
  });

  it("is not a boundary once an assistant row follows it, as in a full history read", () => {
    const later = row("assistant", [{ type: "text", text: "Done." }]);
    expect(findForeignInterruption([reply, teammate, later], [reply, teammate, later], isOwn)).toBe(-1);
  });

  it("takes the arrived copy, the last one in the known rows", () => {
    const known = [reply, teammate, row("assistant", "x"), teammate];
    expect(findForeignInterruption(known, [teammate], isOwn)).toBe(3);
  });
});
