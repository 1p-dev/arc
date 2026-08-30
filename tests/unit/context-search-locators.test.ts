import { describe, expect, it } from "vitest";
import {
  buildFts5Path,
  buildFts5Snippet,
} from "../../easyclaw/src/search/context-search.js";

describe("context_search FTS5 locators", () => {
  it("cites a compaction report at its compaction entry", () => {
    expect(buildFts5Path({
      session_key: "agent:main:long-chat",
      entry_id: "compact-entry-42",
    }, "compaction_report")).toBe(
      "chat:main/long-chat@compact-entry-42 (compaction_report)",
    );
  });

  it("keeps an unproven report locator navigable only at session level", () => {
    expect(buildFts5Path({ session_key: "agent:main:long-chat" }, "compaction_report"))
      .toBe("chat:main/long-chat (compaction_report)");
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
      "chat:main/long-chat@entry-18 (assistant)",
    );
  });

  it("renders a legacy session message without a navigable locator", () => {
    expect(buildFts5Path({
      session_key: "agent:main:long-chat",
      message_role: "user",
    }, "session_message")).toBe(
      "chat:main/long-chat (no entry locator|user)",
    );
  });

  // A canonical key is a routing identity: printing one into a worker's
  // context hands it a string it can mistake for a reply route.
  it("never prints a routable session key for any session doc type", () => {
    const hit = {
      session_key: "agent:main:aa:d49c66ea-1c3f-4925-bb43-4cd8520c48bb",
      entry_id: "entry-18",
      agent_id: "main",
      session_title: "Website launch",
      message_role: "assistant",
    };
    for (const docType of ["session", "session_message", "compaction_report"]) {
      const path = buildFts5Path(hit, docType);
      expect(path).not.toContain("agent:main:aa:");
      expect(path).toContain("chat:main/aa/d49c66ea-1c3f-4925-bb43-4cd8520c48bb");
    }
  });

  it("names the source chat so provenance survives losing the key", () => {
    expect(buildFts5Path({
      session_key: "agent:main:aa:d49c66ea-1c3f-4925-bb43-4cd8520c48bb",
      agent_id: "main",
      session_title: "Website launch",
    }, "session")).toBe(
      'chat:main/aa/d49c66ea-1c3f-4925-bb43-4cd8520c48bb (main, "Website launch")',
    );
  });
});
