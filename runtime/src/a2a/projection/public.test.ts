import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

/** The origin this instance answers for while the file-reference cases run. */
const PUBLIC_ORIGIN = "https://alpha.example";
let previousPublicUrl: string | undefined;

beforeEach(() => {
  previousPublicUrl = process.env.EASY_GATEWAY_PUBLIC_URL;
  process.env.EASY_GATEWAY_PUBLIC_URL = PUBLIC_ORIGIN;
});

afterEach(() => {
  if (previousPublicUrl === undefined) {
    delete process.env.EASY_GATEWAY_PUBLIC_URL;
  } else {
    process.env.EASY_GATEWAY_PUBLIC_URL = previousPublicUrl;
  }
});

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

  it("passes a shared file reference through when it is one this instance can serve", () => {
    const uri = `${PUBLIC_ORIGIN}/__files__/a2a_abcdef/q3.csv`;
    expect(projectForPeer({ kind: "shared_file", name: "q3.csv", uri, bytes: 12 })).toEqual([
      { kind: "file", name: "q3.csv", uri, bytes: 12 },
    ]);
  });

  it("REFUSES a shared file reference that is not on this instance's content route", () => {
    // The arm was an identity function over a caller-supplied string while
    // every other arm sanitised what it passed, so a local path or an internal
    // address crossed unchanged and the only thing stopping one was whoever
    // built the item remembering. This module's header says nothing leaves
    // without it; that has to be true of the arm that carries a LOCATION.
    for (const uri of [
      "file:///home/someone/private/salaries.csv",
      "workspace://main/notes/private.md",
      "/__files__/a2a_abcdef/q3.csv",
      "http://169.254.169.254/latest/meta-data/",
      "https://somewhere-else.example/__files__/a2a_abcdef/q3.csv",
      `${PUBLIC_ORIGIN}/__jobs__/workspace-file?path=/etc/passwd`,
      `${PUBLIC_ORIGIN}/__files__/deadbeefdeadbeefdeadbeefdeadbeef/qr.png`,
      "not a url at all",
    ]) {
      expect(projectForPeer({ kind: "shared_file", name: "q3.csv", uri, bytes: 12 })).toBeNull();
    }
  });

  it("refuses every shared file reference when this instance has no public origin", () => {
    // Fail closed: an instance that cannot be addressed cannot serve a content
    // grant either, so a reference from it is a dead link or a leak.
    delete process.env.EASY_GATEWAY_PUBLIC_URL;
    expect(
      projectForPeer({
        kind: "shared_file",
        name: "q3.csv",
        uri: `${PUBLIC_ORIGIN}/__files__/a2a_abcdef/q3.csv`,
        bytes: 12,
      }),
    ).toBeNull();
  });

  it("carries a string a local actor chose to send, sanitised the same way", () => {
    // The arm exists so the OUTBOUND side goes through this allowlist rather
    // than around it: the operator's own words in a direct chat with an
    // imported agent, and a local agent's explicit teammate message.
    expect(projectForPeer({ kind: "local_message", text: "Could you look at the launch copy?" })).toEqual([
      { kind: "text", text: "Could you look at the launch copy?" },
    ]);
  });

  it("strips local directive markup out of a local actor's own words", () => {
    // `[[reply_to:...]]` and `[[audio_as_voice]]` are routing instructions to
    // THIS instance. A peer would read them as content, and they are exactly as
    // local in a person's sentence as in an agent's reply.
    const parts = projectForPeer({
      kind: "local_message",
      text: "[[reply_to: +15550001111]] Please review this.",
    });
    expect(parts).toEqual([{ kind: "text", text: "Please review this." }]);
  });

  it("redacts a secret-shaped literal a person pasted, and says it did", () => {
    const parts = projectForPeer({
      kind: "local_message",
      text: "use sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA for this",
    });
    expect(parts).toHaveLength(1);
    const first = parts?.[0];
    const text = first && first.kind === "text" ? first.text : "";
    expect(text).not.toContain("sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    expect(text).toContain("redacted");
  });

  it("sends nothing at all rather than an empty message", () => {
    // An empty message is still a message, and would tell a peer that something
    // happened here.
    expect(projectForPeer({ kind: "local_message", text: "   " })).toBeNull();
    expect(projectForPeer({ kind: "local_message", text: "[[audio_as_voice]]" })).toBeNull();
  });

  it("takes the progress notes out of a reply, as whole lines and nothing else", () => {
    // Here a `[*]` line goes to the chat's progress line. On another
    // installation there is no such line, so it would arrive as a stray
    // sentence in the middle of the answer (operator, 2026-09-21).
    const reply = assistantRow(
      "[*] Checking the calendar\nYou are free on Tuesday.\n[*] Looking at Wednesday\nStart a line with [*] to write a note.",
    );
    expect(projectForPeer({ kind: "transcript_message", message: reply })).toEqual([
      { kind: "text", text: "You are free on Tuesday.\nStart a line with [*] to write a note." },
    ]);
  });

  it("does not lose the answer when a note and the answer are two text blocks of one row", () => {
    // THE ONE THAT BIT WHILE THIS WAS BEING WRITTEN. The row reader joins a
    // row's text blocks with nothing between them, so these two read back as
    // the single line `[*] Reading the fileThe file has three sections.`, and a
    // strip applied after the join took the whole answer out with the note.
    // Notes are taken out block by block, before the row is read.
    const blocks = {
      role: "assistant",
      content: [
        { type: "text", text: "[*] Reading the file" },
        { type: "toolCall", id: "call-1", name: "read", arguments: {} },
        { type: "text", text: "The file has three sections." },
      ],
    };
    const before = JSON.stringify(blocks);
    expect(projectForPeer({ kind: "transcript_message", message: blocks })).toEqual([
      { kind: "text", text: "The file has three sections." },
    ]);
    // The other order, and a note in the middle of a block.
    const answerFirst = {
      role: "assistant",
      content: [
        { type: "text", text: "The file has three sections.\n[*] Counting the lines\nAnd ninety lines." },
        { type: "text", text: "[*] Done" },
      ],
    };
    expect(projectForPeer({ kind: "transcript_message", message: answerFirst })).toEqual([
      { kind: "text", text: "The file has three sections.\nAnd ninety lines." },
    ]);
    // The row handed in is the local transcript's, and is not written to.
    expect(JSON.stringify(blocks)).toBe(before);
  });

  it("never takes a line out of a fenced code block", () => {
    const code = "Here it is:\n```md\n[*] the file's own line\n```";
    expect(projectForPeer({ kind: "transcript_message", message: assistantRow(code) })).toEqual([
      { kind: "text", text: code },
    ]);
  });

  it("sends NOTHING for a reply that was only progress notes, never an empty message", () => {
    // Null is what every caller reads as "send nothing": the row reader skips
    // the row (`conversation/reply-source.test.ts` pins that end) and the task
    // settles without a message.
    const onlyNotes = assistantRow("[*] Checking\n[*] Still checking\n");
    expect(projectForPeer({ kind: "transcript_message", message: onlyNotes })).toBeNull();
    expect(projectForPeer({ kind: "local_message", text: "[*] Checking" })).toBeNull();
    expect(projectAllForPeer([{ kind: "transcript_message", message: onlyNotes }])).toEqual([]);
  });

  it("takes them out of a local agent's own message too, by the same sanitiser", () => {
    expect(projectForPeer({ kind: "local_message", text: "[*] Drafting the question\nWhat is your lead time?" })).toEqual([
      { kind: "text", text: "What is your lead time?" },
    ]);
  });

  it("leaves the local row exactly as it was: the notes are this instance's to keep", () => {
    const row = assistantRow("[*] Checking the calendar\nYou are free on Tuesday.");
    const before = JSON.stringify(row);
    projectForPeer({ kind: "transcript_message", message: row });
    expect(JSON.stringify(row)).toBe(before);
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
