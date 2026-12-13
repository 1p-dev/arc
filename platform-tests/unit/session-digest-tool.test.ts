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
import {
  restoreStateDirEnv,
  setStateDirEnv,
  snapshotStateDirEnv,
} from "../../runtime/src/test-helpers/state-dir-env.js";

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

  it("reads a transcriptFile directly from an agent's sessions folder and reports file_not_found for a missing one", async () => {
    const tool = createSessionDigestTool(undefined, "main");
    const snapshot = snapshotStateDirEnv();
    const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "session-digest-"));
    try {
      setStateDirEnv(dir);
      const sessions = nodePath.join(dir, "agents", "main", "sessions");
      nodeFs.mkdirSync(sessions, { recursive: true });
      const file = nodePath.join(sessions, "t.jsonl");
      nodeFs.writeFileSync(file, "");
      files.readTranscript.mockResolvedValue(entries({ message: { role: "user", content: "Direct" } }));
      expect(text(await tool.execute("6", { transcriptFile: file }))).toContain("### Operator\n\nDirect");
      expect(files.loadSessionMeta).not.toHaveBeenCalled();

      const missing = nodePath.join(sessions, "missing.jsonl");
      expect(JSON.parse(text(await tool.execute("7", { transcriptFile: missing })))).toMatchObject({
        error: "transcript_file_not_accepted",
      });

      // Opens the resolved realpath rather than the caller-supplied symlink (T-1208 P3 gap 3).
      const alias = nodePath.join(sessions, "alias.jsonl");
      nodeFs.symlinkSync(file, alias);
      files.readTranscript.mockClear();
      files.readTranscript.mockResolvedValue(entries({ message: { role: "user", content: "Resolved" } }));
      expect(text(await tool.execute("8", { transcriptFile: alias }))).toContain("### Operator\n\nResolved");
      expect(files.readTranscript).toHaveBeenCalledWith(nodeFs.realpathSync(file), {
        limit: 10_000,
        roles: ["user", "assistant"],
      });
    } finally {
      restoreStateDirEnv(snapshot);
      nodeFs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses traversal agent folders from sessionKey before looking up deleted transcripts (T-1208 P3 gap 1)", async () => {
    const tool = createSessionDigestTool(undefined, "main");
    files.loadSessionMeta.mockResolvedValue(null);
    expect(JSON.parse(text(await tool.execute("9", { sessionKey: "agent:..:x" })))).toMatchObject({
      error: "session_not_found",
    });
    expect(files.findDeletedTranscriptById).not.toHaveBeenCalled();
  });
});
