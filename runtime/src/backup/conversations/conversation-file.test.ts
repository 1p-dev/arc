import { describe, expect, it } from "vitest";
import { CONVERSATION_FILE_FORMAT, parseConversationFile } from "./conversation-file.js";

const base = {
  format: CONVERSATION_FILE_FORMAT,
  version: 1,
  source: "ChatGPT",
  sourceId: "conv-1",
  title: "Trip planning",
  createdAt: "2026-03-01T10:00:00Z",
  projectId: "00000000-0000-0000-0000-000000000000",
  messages: [
    { role: "user", text: "Where should we go?", at: "2026-03-01T10:00:00Z" },
    { role: "assistant", text: "Lisbon.", model: "GPT Luna 6.1", at: "2026-03-01T10:00:05Z" },
  ],
};

function parse(value: unknown) {
  return parseConversationFile(JSON.stringify(value));
}

describe("parseConversationFile", () => {
  it("accepts a well-formed conversation", () => {
    const result = parse(base);
    expect(result.ok).toBe(true);
  });

  it("says why text that is not JSON is refused", () => {
    const result = parseConversationFile("{not json");
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.problems[0]).toMatch(/^not JSON/);
  });

  it("refuses another format or version", () => {
    expect(parse({ ...base, format: "chatgpt-export" }).ok).toBe(false);
    expect(parse({ ...base, version: 2 }).ok).toBe(false);
  });

  it("refuses fields the format does not have, so a converter's typo is not silently dropped", () => {
    const result = parse({ ...base, messages: [{ role: "user", txt: "hi" }] });
    expect(result.ok).toBe(false);
  });

  it("refuses a role other than user or assistant", () => {
    expect(parse({ ...base, messages: [{ role: "system", text: "You are..." }] }).ok).toBe(false);
  });

  it("refuses a model on a user message, a time that does not parse, and an empty message", () => {
    const result = parse({
      ...base,
      createdAt: "yesterday",
      messages: [
        { role: "user", text: "hi", model: "gpt" },
        { role: "assistant", text: "  " },
        { role: "user", text: "x", at: "soon" },
      ],
    });
    expect(result.ok).toBe(false);
    const problems = result.ok ? [] : result.problems;
    expect(problems).toEqual([
      "/createdAt: not an ISO 8601 time",
      "/messages/0/model: only an assistant reply names a model",
      "/messages/1: says nothing and carries no file",
      "/messages/2/at: not an ISO 8601 time",
    ]);
  });

  it("accepts a message with only a file", () => {
    const result = parse({ ...base, messages: [{ role: "user", text: "", files: [{ path: "a.png" }] }] });
    expect(result.ok).toBe(true);
  });

  it("caps the problems it reports", () => {
    const messages = Array.from({ length: 40 }, () => ({ role: "assistant", text: "" }));
    const result = parse({ ...base, messages });
    expect(result.ok).toBe(false);
    expect(result.ok ? 0 : result.problems.length).toBe(10);
  });

  it("refuses a conversation with no messages", () => {
    expect(parse({ ...base, messages: [] }).ok).toBe(false);
  });
});
