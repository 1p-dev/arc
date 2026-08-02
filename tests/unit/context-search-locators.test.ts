import { describe, expect, it } from "vitest";
import {
  buildFts5Path,
  buildFts5Snippet,
} from "../../plugin/src/tools/context-search.js";

describe("context_search FTS5 locators", () => {
  it("cites a compaction report at its compaction entry", () => {
    expect(buildFts5Path({
      session_key: "agent:main:long-chat",
      entry_id: "compact-entry-42",
    }, "compaction_report")).toBe(
      "session:agent:main:long-chat@compact-entry-42 (compaction_report)",
    );
  });

  it("keeps an unproven report locator navigable only at session level", () => {
    expect(buildFts5Path({ session_key: "agent:main:long-chat" }, "compaction_report"))
      .toBe("session:agent:main:long-chat (compaction_report)");
  });

  it("uses the highlighted report body as the snippet", () => {
    expect(buildFts5Snippet({
      body: "fallback",
      _formatted: { body: "The <mark>important</mark> compacted detail" },
    }, "compaction_report")).toBe("The important compacted detail");
  });

  it("cites a session message at its durable entry id", () => {
    expect(buildFts5Path({
      session_key: "agent:main:long-chat",
      entry_id: "entry-18",
      message_role: "assistant",
    }, "session_message")).toBe(
      "session:agent:main:long-chat@entry-18 (assistant)",
    );
  });

  it("renders a legacy session message without a navigable locator", () => {
    expect(buildFts5Path({
      session_key: "agent:main:long-chat",
      message_role: "user",
    }, "session_message")).toBe(
      "legacy-session-message:agent:main:long-chat (no entry locator|user)",
    );
  });
});
