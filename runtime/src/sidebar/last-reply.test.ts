import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateVisibleIndexMessage } from "../sessions/unread-visible-text.js";
import { LAST_REPLY_MAX_CHARS, lastReplyLineOf, replyLine } from "./last-reply.js";

const imported = vi.hoisted(() => new Set<string>());

vi.mock("../agents/policy/imported-agents.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isImportedAgentId: (agentId: string) => imported.has(agentId),
}));

afterEach(() => imported.clear());

const CHAT = "agent:main:aa:chat";

function lineOf(message: unknown, agentId = "main", teamChatDisplay: "show" | "hide" = "show"): string | null {
  const visibility = evaluateVisibleIndexMessage({
    sessionKey: CHAT,
    message,
    resolveTeamChatDisplay: () => teamChatDisplay,
    hasReadingSurface: () => false,
  });
  return lastReplyLineOf({ message, agentId, visibility });
}

const reply = (text: string, extra: Record<string, unknown> = {}) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  provider: "a-provider",
  model: "a-model",
  ...extra,
});

describe("replyLine", () => {
  it.each([
    ["emphasis and inline code", "**Done:** the _report_ is in `out.txt`.", "Done: the report is in out.txt."],
    ["a link keeps its words only", "See [the plan](https://example.com/a?b=c) first.", "See the plan first."],
    ["a heading", "## Result\n\nAll good.", "Result"],
    ["the sentence before a list", "Three things:\n\n- one\n- two", "Three things:"],
    ["a list alone gives its first item", "- one\n- two", "one"],
    ["a quote", "> as you said\n\nYes.", "as you said"],
    ["a code block is passed over", "```ts\nconst a = 1;\n```\n\nThat is the fix.", "That is the fix."],
    ["nothing but a code block gives its first line", "```sh\nls -la\n```", "ls -la"],
    ["a rule is no words", "---\n\nNext part.", "Next part."],
    ["a table row loses its bars", "| Name | Size |\n|---|---|\n| a | 1 |", "Name Size"],
    ["the first line only", "First line\nsecond line", "First line"],
    ["an emoji is a reply", "👍", "👍"],
    ["characters that hide or reorder text", "safe\u202Etxt\u200B name", "safetxt name"],
    ["files alone give no words", '<chat-attachments>[{"path":"a.png"}]</chat-attachments>', ""],
    ["words beside files", 'Here it is.\n<chat-attachments>[{"path":"a.png"}]</chat-attachments>', "Here it is."],
    ["words after a long list of files", `<chat-attachments>${"x".repeat(5_000)}</chat-attachments>\nDone.`, "Done."],
    ["nothing", "  \n\n", ""],
  ])("%s", (_name, markdown, expected) => {
    expect(replyLine(markdown)).toBe(expected);
  });

  it("is cut at its limit without splitting a character in two", () => {
    expect(replyLine("a".repeat(500))).toHaveLength(LAST_REPLY_MAX_CHARS);
    const line = replyLine(`${"a".repeat(LAST_REPLY_MAX_CHARS - 1)}😀 more`);
    expect(line).toBe("a".repeat(LAST_REPLY_MAX_CHARS - 1));
  });
});

describe("lastReplyLineOf", () => {
  it("takes the words of the chat's own agent, from a model or a coding harness", () => {
    expect(lineOf(reply("Here it is."))).toBe("Here it is.");
    expect(lineOf(reply("From the harness.", { provider: "player-one", model: "acp-runtime" }))).toBe(
      "From the harness.",
    );
  });

  it.each([
    ["a person's message", { role: "user", content: "hello" }],
    ["a tool result", { role: "toolResult", content: [{ type: "text", text: "output" }] }],
    ["a silent reply", reply("NO_REPLY")],
    ["a reply that is only a card", { role: "assistant", content: [{ type: "toolCall", name: "ui_show" }] }],
    ["a typed system line", reply("[Response interrupted]", { playerOneSystem: { type: "abort-notice" } })],
    ["a hidden row", reply("internal", { playerOneDisplay: { hidden: true } })],
    ["a scheduled task's post", reply("Daily report", { playerOneScheduledTask: { jobId: "job-1" } })],
    ["the live voice model's words", reply("Hi there", { remoteLiveVoice: { speaker: "voice-model", provider: "x" } })],
    ["a row a client appended", { role: "assistant", content: [{ type: "text", text: "Appended." }] }],
    ["a reply imported from another product", reply("From there.", { importedFrom: { source: "another-product" } })],
    ["a command's answer", reply("Model set.", { provider: "player-one", model: "gateway-injected" })],
    ["a copy of what went to a channel", reply("Sent.", { provider: "player-one", model: "delivery-mirror" })],
    ["the same from an older build", reply("Sent.", { provider: "openclaw", model: "delivery-mirror" })],
  ])("never takes %s", (_name, message) => {
    expect(lineOf(message)).toBeNull();
  });

  it.each(["show", "hide"] as const)("never takes a message between agents (team chat: %s)", (display) => {
    expect(lineOf(reply("[Team Chat Message]: please check this"), "main", display)).toBeNull();
  });

  it("takes the part of a reply that was there when it was stopped", () => {
    const stopped = { provider: "player-one", model: "gateway-injected", playerOneAbort: { aborted: true } };
    expect(lineOf(reply("I was about to", stopped))).toBe("I was about to");
  });

  it("takes the answer of an agent on another installation, which the runtime writes down for it", () => {
    imported.add("remote-helper");
    const injected = { provider: "player-one", model: "gateway-injected" };
    const written = reply("Answer from there.", { ...injected, idempotencyKey: "a2a:run_output:g1:c1:m1" });
    expect(lineOf(written, "remote-helper")).toBe("Answer from there.");
    expect(lineOf(written, "main")).toBeNull();
    // A command's answer in the same chat is still the runtime's own.
    expect(lineOf(reply("Model set.", injected), "remote-helper")).toBeNull();
    expect(lineOf(reply("Model set.", { ...injected, idempotencyKey: "run-1" }), "remote-helper")).toBeNull();
  });
});
