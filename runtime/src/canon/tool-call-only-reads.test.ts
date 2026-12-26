import { describe, expect, it } from "vitest";
import { toolCallOnlyReads } from "./tool-call-only-reads.js";

describe("toolCallOnlyReads", () => {
  it.each([
    ["read", { path: "notes.md" }],
    ["web_search", { query: "weather" }],
    ["sessions_history", { sessionKey: "agent:main:main" }],
    ["workspace_read_file", { path: "a.md" }],
    ["skills_load", { names: ["writing-style"] }],
    ["context_search", { query: "invoices" }],
    ["context_search", { action: "read", path: "a.md" }],
    ["tools_load", { tools: ["lock"] }],
    ["tools_load", { tools: ["read"], call: { path: "notes.md" } }],
  ])("%s %j only reads", (name, args) => {
    expect(toolCallOnlyReads(name, args)).toBe(true);
  });

  it.each([
    ["write", { path: "notes.md", content: "x" }],
    ["message", { action: "send", text: "hi" }],
    ["web_fetch", { url: "https://example.com" }],
    ["workspace_read_file", { path: "a.md", confirm: "token", reason: "needed" }],
    ["skills_load", { names: ["writing-style"], persistent: true }],
    ["context_search", { action: "set_defaults" }],
    ["tools_load", { tools: ["write"], call: { path: "a.md", content: "x" } }],
    ["some_tool_nobody_listed", {}],
    ["tools_load", { tools: ["write"], call: '{"path":"a.md","content":"x"}' }],
    ["tools_load", { tools: ["write"], Call: { path: "a.md", content: "x" } }],
    ["skills_load", { names: ["writing-style"], persistent: "true" }],
    ["context_search", { Action: "set_defaults" }],
    ["context_search", { _action: "set_defaults" }],
    ["workspace_read_file", { path: "a.md", Confirm: "token" }],
    ["skills_load", { names: ["writing-style"], Persistent: true }],
    ["tools_load", '{"tools":["write"],"call":{"path":"a.md","content":"x"}}'],
    ["context_search", '{"action":"set_defaults"}'],
  ])("%s %j may have changed something", (name, args) => {
    expect(toolCallOnlyReads(name, args)).toBe(false);
  });
});
