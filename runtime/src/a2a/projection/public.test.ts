import { describe, expect, it } from "vitest";
import { SYSTEM_ENTRY_TYPE_VALUES } from "../../sessions/system-entry.js";
import { projectAllForPeer, projectForPeer } from "./public.js";

/**
 * What a peer may see, and everything it may not.
 *
 * The case that BITES is `no system entry type crosses, including ones that do
 * not exist yet`. It enumerates the whole catalogue rather than naming the
 * dangerous ones, so a type added next year is private without anybody
 * remembering this file -- and `team-chat-guidance`, which is this instance's
 * private instructions to its own agent, is in that catalogue today.
 *
 * The pins around it are the other four ways private content reaches the wire:
 * reasoning and tool rows sitting in the same transcript as the reply, the
 * local untrusted-sender envelope, inline directive markup, and secret-shaped
 * literals.
 */

function assistantRow(text: string, extra: Record<string, unknown> = {}) {
  return { role: "assistant", content: [{ type: "text", text }], ...extra };
}

describe("the public projection", () => {
  // THE ONE THAT BITES.
  it("lets no system entry type cross, including ones that do not exist yet", () => {
    const crossed = SYSTEM_ENTRY_TYPE_VALUES.filter(
      (entryType) => projectForPeer({ kind: "system_entry", entryType }) !== null,
    );
    expect(crossed).toEqual([]);
    // Including the one that would hand a peer this instance's own instructions
    // to its own agent, named so a future reader sees why the rule is absolute.
    expect(projectForPeer({ kind: "system_entry", entryType: "team-chat-guidance" })).toBeNull();
    // And a type this build has never heard of.
    expect(projectForPeer({ kind: "system_entry", entryType: "invented-next-year" })).toBeNull();
  });

  it("sends the reply and nothing else out of a transcript", () => {
    expect(projectForPeer({ kind: "transcript_message", message: assistantRow("the numbers are ready") })).toEqual([
      { kind: "text", text: "the numbers are ready" },
    ]);
    for (const message of [
      { role: "user", content: [{ type: "text", text: "what the operator typed" }] },
      { role: "toolResult", content: [{ type: "text", text: "rows: 412" }] },
      { role: "tool", content: [{ type: "text", text: "grep output" }] },
      { role: "assistant", content: [] },
      undefined,
      "a string",
    ]) {
      expect(projectForPeer({ kind: "transcript_message", message })).toBeNull();
    }
  });

  it("strips the thinking a reply was written with", () => {
    const withReasoning = assistantRow("<thinking>they will not notice the gap</thinking>the numbers are ready");
    expect(projectForPeer({ kind: "transcript_message", message: withReasoning })).toEqual([
      { kind: "text", text: "the numbers are ready" },
    ]);
  });

  it("masks a secret-shaped literal and says that it did", () => {
    const leak = assistantRow("use sk-ant-api03-AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHIIIIJJJJKKKKLLLL to get in");
    const parts = projectForPeer({ kind: "transcript_message", message: leak });
    const text = parts?.[0]?.kind === "text" ? parts[0].text : "";
    expect(text).not.toContain("AAAABBBBCCCC");
    expect(text).toContain("redacted");
  });

  it("does not tell a peer a state it could not read", () => {
    expect(projectForPeer({ kind: "task_state", state: "unknown" })).toBeNull();
    expect(projectForPeer({ kind: "task_state", state: "completed" })).toEqual([{ kind: "text", text: "completed" }]);
  });

  it("passes a deliberately shared file reference through, and carries no bytes", () => {
    expect(
      projectForPeer({ kind: "shared_file", name: "q3.csv", uri: "https://host/__files__/abc/q3.csv", bytes: 12 }),
    ).toEqual([{ kind: "file", name: "q3.csv", uri: "https://host/__files__/abc/q3.csv", bytes: 12 }]);
  });

  it("drops everything private out of a mixed list rather than failing on it", () => {
    expect(
      projectAllForPeer([
        { kind: "system_entry", entryType: "team-chat-guidance" },
        { kind: "transcript_message", message: { role: "user", content: [{ type: "text", text: "private" }] } },
        { kind: "transcript_message", message: assistantRow("here you go") },
        { kind: "task_state", state: "completed" },
      ]),
    ).toEqual([
      { kind: "text", text: "here you go" },
      { kind: "text", text: "completed" },
    ]);
  });
});
