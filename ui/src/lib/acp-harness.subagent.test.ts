import { describe, expect, it } from "vitest";
import type { SessionGroupMemberRow } from "@/monitors/hooks";
import { harnessSubagentNoticeText, harnessSubagentOfChat } from "./acp-harness";

// Frank, 2026-11-21: a harness subagent's session has no chat input, only a notice that names the harness and points
// at the main chat. Decided from the row the gateway made for it (`harnessSubagent`), never from text.
describe("a harness subagent's chat", () => {
  const row = (key: string, extra: Partial<SessionGroupMemberRow> = {}) => ({ key, ...extra }) as SessionGroupMemberRow;
  const sub = "agent:claude:subagent:harness-0123456789abcdef01234567";
  const parent = "agent:claude:acp:4f1c";

  it("is read from its own row's mark, and no other chat is one", () => {
    const group = {
      activeKey: sub,
      members: [row(parent), row(sub, { harnessSubagent: { harness: "claude", parentSessionKey: parent } })],
    };
    expect(harnessSubagentOfChat({ sessionKey: sub, group })).toEqual({ harness: "claude", parentSessionKey: parent });
    expect(harnessSubagentOfChat({ sessionKey: parent, group: { ...group, activeKey: parent } })).toBeNull();
    // An ordinary helper's key looks the same; only the mark makes it a harness's subagent.
    expect(harnessSubagentOfChat({ sessionKey: "agent:main:subagent:abc", group: { members: [row("agent:main:subagent:abc")] } })).toBeNull();
    expect(harnessSubagentOfChat({ sessionKey: sub, group: null })).toBeNull();
  });

  it("names its harness and sends the person to the main chat", () => {
    const text = harnessSubagentNoticeText("codex");
    expect(`${text.lead}${text.link}${text.tail}`).toBe(
      "Codex doesn't let you chat with its subagents directly. To change what this one is doing, message the main chat.",
    );
    expect(harnessSubagentNoticeText("claude").lead.startsWith("Claude Code doesn't let you chat")).toBe(true);
  });
});
