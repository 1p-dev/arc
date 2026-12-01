import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
/**
 * Characterisation of the session_digest tool: how it resolves the transcript
 * (self, a pasted lane id, a direct file, the deleted-archive fallback) and
 * what the digest keeps, strips, labels and truncates (plugin-migration
 * chunk 09).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const files = vi.hoisted(() => ({
  loadSessionMeta: vi.fn(),
  resolveSessionFile: vi.fn(),
  readTranscript: vi.fn(),
  parseAgentIdFromKey: vi.fn((key: string) => key.split(":")[1] || "main"),
  findDeletedTranscriptById: vi.fn(),
}));

vi.mock("../../runtime/src/sessions/session-files.js", async (importOriginal) => ({
  // importOriginal plus overrides: a bare factory would blank the transcript
  // readers for every other importer in the graph.
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionMeta: files.loadSessionMeta,
  resolveSessionFile: files.resolveSessionFile,
  parseAgentIdFromKey: files.parseAgentIdFromKey,
  findDeletedTranscriptById: files.findDeletedTranscriptById,
}));
vi.mock("../../runtime/src/sessions/transcript-read.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readTranscript: files.readTranscript,
}));

import { createSessionDigestTool } from "../../runtime/src/agents/tools/sessions/session-digest.js";
import { STRANGER_USER_SPEAKER_KINDS, userSpeakerKind } from "../../runtime/src/sessions/message-speaker.js";

const FENCE = /<<<EXTERNAL_UNTRUSTED_CONTENT id="([0-9a-f]+)">>>[\s\S]*?<<<END_EXTERNAL_UNTRUSTED_CONTENT id="\1">>>/g;
import {
  AGENT_FIRST,
  AGENT_SECOND,
  OMITTED_ENTRY_TEXTS,
  OPERATOR_FIRST,
  OPERATOR_SECOND,
  OTHER_SPEAKERS,
  otherSpeakerChatMessages,
  TYPED_ENTRY_TEXT,
  typedEntryChatMessages,
} from "../../runtime/src/test-helpers/typed-entry-transcript.js";

type Entry = { message?: { role: string; content: unknown } };

function entries(...items: Entry[]): { entries: Entry[]; total: number } {
  return { entries: items, total: items.length };
}

function text(result: { content: Array<{ type: string; text: string }> }): string {
  return result.content[0].text;
}

beforeEach(() => {
  vi.clearAllMocks();
  files.loadSessionMeta.mockResolvedValue({ sessionId: "sid-1" });
  files.resolveSessionFile.mockResolvedValue("/transcripts/sid-1.jsonl");
  files.findDeletedTranscriptById.mockResolvedValue(null);
  files.readTranscript.mockResolvedValue(entries());
});

describe("session_digest resolution", () => {
  it("registers under the contract name with the shared input schema", () => {
    const tool = createSessionDigestTool("agent:main:aa:caller", "main");
    expect(tool.name).toBe("session_digest");
    expect(tool.parameters).toMatchObject({ type: "object" });
  });

  it("resolves 'self' to the caller's key and refuses it when there is no caller", async () => {
    const withCaller = createSessionDigestTool("agent:main:aa:caller", "main");
    await withCaller.execute("1", { sessionKey: "self" });
    expect(files.loadSessionMeta).toHaveBeenCalledWith("agent:main:aa:caller");

    const without = createSessionDigestTool(undefined, "main");
    expect(JSON.parse(text(await without.execute("2", { sessionKey: "self" })))).toEqual({
      error: "no_self_session",
      message: "Cannot resolve 'self' -- caller session key not available.",
    });
  });

  it("forgives a pasted 'session:' lane id and reads the transcript through the store", async () => {
    const tool = createSessionDigestTool(undefined, "main");
    files.readTranscript.mockResolvedValue(entries({ message: { role: "user", content: "Hello there" } }));
    await tool.execute("3", { sessionKey: "session:agent:main:aa:pasted" });
    expect(files.loadSessionMeta).toHaveBeenCalledWith("agent:main:aa:pasted");
    expect(files.resolveSessionFile).toHaveBeenCalledWith({ sessionId: "sid-1" }, "agent:main:aa:pasted");
    expect(files.readTranscript).toHaveBeenCalledWith("/transcripts/sid-1.jsonl", {
      limit: 10_000,
      roles: ["user", "assistant"],
    });
  });

  it("falls back to a deleted transcript when the store has no entry, else reports session_not_found", async () => {
    const tool = createSessionDigestTool(undefined, "main");
    files.loadSessionMeta.mockResolvedValue(null);
    files.findDeletedTranscriptById.mockResolvedValueOnce("/transcripts/deleted.jsonl");
    files.readTranscript.mockResolvedValue(entries({ message: { role: "assistant", content: "Back" } }));
    expect(text(await tool.execute("4", { sessionKey: "agent:bay:aa:gone" }))).toContain("### Assistant\n\nBack");
    expect(files.findDeletedTranscriptById).toHaveBeenCalledWith("bay", "agent:bay:aa:gone");

    files.findDeletedTranscriptById.mockResolvedValueOnce(null);
    expect(JSON.parse(text(await tool.execute("5", { sessionKey: "agent:bay:aa:gone" })))).toEqual({
      error: "session_not_found",
      message: "Could not locate transcript. Provide a sessionKey or transcriptFile path.",
    });
  });

  it("reads a transcriptFile directly and reports file_not_found for a missing one", async () => {
    const tool = createSessionDigestTool(undefined, "main");
    const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "session-digest-"));
    const file = nodePath.join(dir, "t.jsonl");
    nodeFs.writeFileSync(file, "");
    files.readTranscript.mockResolvedValue(entries({ message: { role: "user", content: "Direct" } }));
    expect(text(await tool.execute("6", { transcriptFile: file }))).toContain("### Operator\n\nDirect");
    expect(files.loadSessionMeta).not.toHaveBeenCalled();

    const missing = nodePath.join(dir, "missing.jsonl");
    expect(JSON.parse(text(await tool.execute("7", { transcriptFile: missing })))).toEqual({
      error: "file_not_found",
      message: `Transcript file not found: ${missing}`,
    });
    nodeFs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("session_digest content", () => {
  it("keeps only operator and assistant text, strips thinking and tool blocks, and counts what it kept", async () => {
    const tool = createSessionDigestTool(undefined, "main");
    files.readTranscript.mockResolvedValue({
      entries: [
        { message: { role: "user", content: "  Question?  " } },
        {
          message: {
            role: "assistant",
            content: [
              { type: "thinking", text: "private" },
              { type: "text", text: "Answer one." },
              { type: "tool_use", name: "exec" },
              { type: "text", text: "Answer two." },
            ],
          },
        },
        { message: { role: "tool", content: "tool output" } },
        { message: { role: "system", content: "system prompt" } },
        { message: { role: "assistant", content: [{ type: "image" }] } },
        {},
      ],
      total: 9,
    });
    const digest = text(await tool.execute("8", { sessionKey: "agent:main:aa:x" }));
    expect(digest).toBe(
      [
        "# Session Digest",
        "",
        "Messages: 2 of 9 (conversation only)",
        "",
        "---",
        "### Operator\n\nQuestion?\n",
        "---\n",
        "### Assistant\n\nAnswer one.\n\nAnswer two.\n",
      ].join("\n"),
    );
    expect(digest).not.toContain("private");
    expect(digest).not.toContain("tool output");
  });

  it("truncates at maxChars, keeps a partial block only when there is room, and says so in the header", async () => {
    const tool = createSessionDigestTool(undefined, "main");
    const long = "L".repeat(600);
    files.readTranscript.mockResolvedValue(
      entries(
        { message: { role: "user", content: "short" } },
        { message: { role: "assistant", content: long } },
        { message: { role: "user", content: "never reached" } },
      ),
    );
    const roomy = text(await tool.execute("9", { sessionKey: "agent:main:aa:x", maxChars: 400 }));
    expect(roomy).toContain("Messages: 2 of 3 (conversation only) *(truncated)*");
    expect(roomy).toContain("*(truncated)*\n");
    expect(roomy).not.toContain("never reached");
    expect(roomy).toContain(`L${"L".repeat(400 - "### Operator\n\nshort\n".length - 51)}`);

    const tight = text(await tool.execute("10", { sessionKey: "agent:main:aa:x", maxChars: 120 }));
    expect(tight).toContain("Messages: 1 of 3 (conversation only) *(truncated)*");
    expect(tight).not.toContain("LLLL");
  });

  // Typed system entries are stored as user rows; the digest Engram reads put
  // a Sidekick line and a mode change under "### Operator".
  it("never puts a typed system entry under Operator, and keeps only the durable ones", async () => {
    const tool = createSessionDigestTool(undefined, "main");
    const messages = typedEntryChatMessages();
    files.readTranscript.mockResolvedValue({
      entries: messages.map((message) => ({ message })),
      total: messages.length,
    });
    const digest = text(await tool.execute("12", { sessionKey: "agent:main:aa:x" }));
    expect(digest).toBe(
      [
        "# Session Digest",
        "",
        `Messages: 7 of ${messages.length} (conversation only)`,
        "",
        "---",
        [
          `### System:sidekick-mode-changed\n\n[system] ${TYPED_ENTRY_TEXT.sidekick}\n`,
          `### System:mode-change\n\n[system] ${TYPED_ENTRY_TEXT.mode}\n`,
          `### Operator\n\n${OPERATOR_FIRST}\n`,
          `### Assistant\n\n${AGENT_FIRST}\n`,
          `### System:job-completion\n\n[system] ${TYPED_ENTRY_TEXT.jobCompletion}\n`,
          `### Operator\n\n${OPERATOR_SECOND}\n`,
          `### Assistant\n\n${AGENT_SECOND}\n`,
        ].join("\n---\n\n"),
      ].join("\n"),
    );
    for (const omitted of OMITTED_ENTRY_TEXTS) {
      expect(digest).not.toContain(omitted);
    }
  });

  // The 0.3.274 shakedown: main's own teammate sends and a teammate's reply
  // were filed under "### Operator". Only the operator's own words are.
  it("puts only the operator's words under Operator and names every other speaker", async () => {
    const tool = createSessionDigestTool(undefined, "main");
    const messages = otherSpeakerChatMessages();
    files.readTranscript.mockResolvedValue({
      entries: messages.map((message) => ({ message })),
      total: messages.length,
    });
    const digest = text(await tool.execute("13", { sessionKey: "agent:main:aa:x" }));
    expect(
      digest.startsWith(`# Session Digest\n\nMessages: ${messages.length} of ${messages.length} (conversation only)\n`),
    ).toBe(true);
    expect([...digest.matchAll(/^### (.+)$/gm)].map((match) => match[1])).toEqual([
      "Operator",
      "Assistant",
      ...OTHER_SPEAKERS.map((speaker) => speaker.label),
      "Operator",
      "Assistant",
    ]);
    // A connected instance's, a harness's and an app's words keep their name
    // and come fenced, as search fences them (review of A3, round 2, S3).
    const unfenced = digest.replace(FENCE, "[fenced]");
    const fenced = OTHER_SPEAKERS.filter((speaker) =>
      STRANGER_USER_SPEAKER_KINDS.has(userSpeakerKind(speaker.message)),
    );
    expect(fenced.map((speaker) => speaker.label)).toHaveLength(3);
    for (const speaker of OTHER_SPEAKERS) {
      expect(digest).toContain(speaker.text);
      expect(unfenced.includes(speaker.text), speaker.label).toBe(!fenced.includes(speaker));
    }
    for (const own of [OPERATOR_FIRST, AGENT_FIRST, OPERATOR_SECOND, AGENT_SECOND]) {
      expect(unfenced).toContain(own);
    }
  });

  it("answers plainly when no conversation content survives", async () => {
    const tool = createSessionDigestTool(undefined, "main");
    files.readTranscript.mockResolvedValue(
      entries({ message: { role: "tool", content: "x" } }, { message: { role: "user", content: "   " } }),
    );
    expect(text(await tool.execute("11", { sessionKey: "agent:main:aa:x" }))).toBe(
      "No conversation content found in this session.",
    );
  });

  it("redacts run_notice callback URLs and NOTIFY_URL assignments while keeping legitimate webhooks intact", async () => {
    const syntheticSlug = "rn_DigestSynth0123456789ab"; // secret-scan-ok: synthetic fixture
    const syntheticUrl = `https://arc.example.com/webhooks/${syntheticSlug}`;
    const telephonyUrl = "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa";
    const tool = createSessionDigestTool(undefined, "main");
    files.readTranscript.mockResolvedValue(
      entries(
        { message: { role: "user", content: "Run tests on cmt" } },
        {
          message: {
            role: "assistant",
            content: `Started with RUN_ON_NOTIFY_URL=${syntheticUrl} (${syntheticUrl}); telephony stays ${telephonyUrl}`,
          },
        },
      ),
    );
    const digest = text(await tool.execute("14", { sessionKey: "agent:main:aa:x" }));
    expect(digest).not.toContain(syntheticSlug);
    expect(digest).toContain("RUN_ON_NOTIFY_URL=***");
    expect(digest).toContain("https://arc.example.com/webhooks/***");
    expect(digest).toContain(telephonyUrl);
  });
});
