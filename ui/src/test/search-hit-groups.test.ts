import { describe, expect, it } from "vitest";
import type { SearchHit } from "@/gateway/jobsApi";
import { groupSearchHits, SEARCH_GROUP_VISIBLE_HITS } from "@/lib/search-hit-groups";

function hit(id: string, type: string, extra: Partial<SearchHit> = {}): SearchHit {
  return { id, type, title: id, body: id, source_id: id, ...extra } as SearchHit;
}

const message = (id: string, sessionKey: string) =>
  hit(id, "session_message", { session_key: sessionKey, source_id: `${sessionKey}:lineage:${id}` });

describe("Search page results fold one chat's hits into one result, as a web search folds a site's", () => {
  it("puts every hit of a chat into one result, placed where its best hit ranked", () => {
    // On mai one chat's 13 messages filled a third of the page, each row titled
    // with the chat's name, so they read as copies.
    const groups = groupSearchHits([
      message("a1", "agent:main:aa:chat-a"),
      hit("job-1", "job"),
      message("b1", "agent:main:aa:chat-b"),
      message("a2", "agent:main:aa:chat-a"),
      hit("chat-a-title", "session", { session_key: "agent:main:aa:chat-a" }),
      message("b2", "agent:main:aa:chat-b"),
      hit("report-a", "compaction_report", { session_key: "agent:main:aa:chat-a" }),
    ]);
    expect(groups.map((group) => group.key)).toEqual([
      "chat:agent:main:aa:chat-a",
      "hit:job-1",
      "chat:agent:main:aa:chat-b",
    ]);
    // Within a result the index's rank order is kept: the best hit heads it.
    expect(groups[0].hits.map((h) => h.id)).toEqual(["a1", "a2", "chat-a-title", "report-a"]);
    expect(groups[2].hits.map((h) => h.id)).toEqual(["b1", "b2"]);
  });

  it("never folds hits that are no chat's, even files of one workspace", () => {
    const groups = groupSearchHits([
      hit("f1", "workspace_file", { workspace_id: "ws" }),
      hit("f2", "workspace_file", { workspace_id: "ws" }),
      hit("t1", "task", { job_id: "j" }),
    ]);
    expect(groups.map((group) => group.hits.length)).toEqual([1, 1, 1]);
  });

  it("keeps a chat hit that names no chat on its own, rather than folding it into another's", () => {
    // A message's source_id is `<key>:<lineage>:<seq>`, never a chat key.
    const groups = groupSearchHits([
      hit("orphan-1", "session_message", { source_id: "agent:main:aa:chat-a:lineage:1" }),
      hit("orphan-2", "session_message", { source_id: "agent:main:aa:chat-a:lineage:2" }),
      hit("chat-a", "session", { source_id: "agent:main:aa:chat-a" }),
      message("a1", "agent:main:aa:chat-a"),
    ]);
    expect(groups.map((group) => group.key)).toEqual(["hit:orphan-1", "hit:orphan-2", "chat:agent:main:aa:chat-a"]);
    expect(groups[2].hits.map((h) => h.id)).toEqual(["chat-a", "a1"]);
  });

  it("shows two hits of a chat before 'more from this chat'", () => {
    expect(SEARCH_GROUP_VISIBLE_HITS).toBe(2);
  });
});
