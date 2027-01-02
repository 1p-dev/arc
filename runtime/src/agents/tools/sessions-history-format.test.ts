import { describe, expect, it } from "vitest";
import { buildMcpHarnessRemoteAuthor } from "../../sessions/remote-author.js";
import { OTHER_SPEAKERS } from "../../test-helpers/typed-entry-transcript.js";
import {
  formatHistoryMessage,
  formatHistoryMessageHeader,
  historyMessageLabel,
  historyMessageText,
  isChatHistoryMessage,
  sanitizeHistoryMessage,
} from "./sessions-history-format.js";

/**
 * Who the compact history says spoke. `chat_read`, the inbox and
 * `sessions_history` all read it, so a user row that is not the operator's must
 * say so there, in the words the model's own tag uses.
 */
describe("historyMessageLabel", () => {
  const harness = buildMcpHarnessRemoteAuthor({ keyId: "ak_laptop", displayName: "Claude Code (laptop)" });

  it("names a coding harness as the model's tag does, never as the operator", () => {
    const row = {
      role: "user",
      content: "The build is green.",
      provenance: { kind: "remote_peer", sourceChannel: "mcp", remoteAuthor: harness },
    };

    expect(historyMessageLabel(row)).toBe('agent "Claude Code (laptop)" via MCP, not the operator');
    expect(formatHistoryMessageHeader({ ...row, __playerOne: { seq: 3 } })).toBe(
      '[agent "Claude Code (laptop)" via MCP, not the operator | seq=3]',
    );
  });

  it("names a person or an agent on a connected instance as remote", () => {
    const person = {
      role: "user",
      content: "hello",
      provenance: {
        kind: "remote_peer",
        sourceChannel: "a2a",
        remoteAuthor: { kind: "human", displayName: "Dana", peerId: "peer-1" },
      },
    };
    const agent = {
      role: "user",
      content: "hello",
      provenance: {
        kind: "remote_peer",
        sourceChannel: "a2a",
        remoteAuthor: { kind: "agent", displayName: "Player One (example.test)", peerId: "peer-2" },
      },
    };

    expect(historyMessageLabel(person)).toBe('remote person "Dana"');
    expect(historyMessageLabel(agent)).toBe('remote agent "Player One (example.test)"');
  });

  it("says remote, and nothing more, for a peer's row that carried no author", () => {
    expect(historyMessageLabel({ role: "user", content: "hi", provenance: { kind: "remote_peer" } })).toBe("remote");
  });

  it("marks the owner's private message in a chat another instance opened", () => {
    const row = {
      role: "user",
      content: "keep this between us",
      provenance: { kind: "external_user", sourceChannel: "webchat", localAuthor: { kind: "owner" } },
    };

    expect(historyMessageLabel(row)).toBe("owner, private");
  });

  it("names an app's message on the API as the app's, never the operator's (#772)", () => {
    for (const sourceChannel of ["openai-http", "openresponses-http"]) {
      const row = { role: "user", content: "deploy finished", provenance: { kind: "external_user", sourceChannel } };
      expect(historyMessageLabel(row)).toBe("an app via the API, not typed by the operator");
    }
    const named = {
      role: "user",
      content: "deploy finished",
      provenance: { kind: "external_user", sourceChannel: "openai-http", app: { name: "Raycast" } },
    };
    expect(historyMessageLabel(named)).toBe('an app via the API ("Raycast", as it says), not typed by the operator');
  });

  it("names a teammate, the agent's own send and another agent, never as the operator (0.3.274 shakedown)", () => {
    for (const speaker of OTHER_SPEAKERS) {
      expect(historyMessageLabel(speaker.message), speaker.text).toBe(speaker.label);
    }
    const reply = OTHER_SPEAKERS[0].message;
    expect(formatHistoryMessageHeader({ ...reply, __playerOne: { seq: 7 } })).toBe(
      '[Team chat: message from agent "general", not the operator | seq=7]',
    );
  });

  it("keeps User, Agent and System for everything else", () => {
    expect(historyMessageLabel({ role: "user", content: "hi" })).toBe("User");
    expect(historyMessageLabel({ role: "user", content: "hi", provenance: { kind: "external_user" } })).toBe("User");
    expect(historyMessageLabel({ role: "assistant", content: "hello" })).toBe("Agent");
    expect(historyMessageLabel({ role: "user", content: "x", provenance: { kind: "internal_system" } })).toBe("System");
  });
});

/**
 * A run refused at once left one entry and no reply, so a reader that dropped
 * every typed entry saw the turn it sent and nothing after it, and could not
 * tell "refused" from "still thinking". The record of a refused or failed run
 * is the one kind of entry such a reader keeps, chosen by the entry's type.
 */
describe("isChatHistoryMessage and the record of a refused run", () => {
  const entry = (type: string) => ({
    role: "user",
    content: `[system] ${type}`,
    provenance: { kind: "internal_system" },
    playerOneSystem: { type },
  });
  const keepRefusals = { includeSystem: false, includeTools: false, includeRunRefusals: true };

  it.each(["rate-limit", "usage-limit", "billing", "auth", "api-error", "run-incomplete", "model-refused"])(
    "keeps a %s entry when asked to, and leaves it out by default",
    (type) => {
      expect(isChatHistoryMessage(entry(type), keepRefusals)).toBe(true);
      expect(isChatHistoryMessage(entry(type), { includeSystem: false, includeTools: false })).toBe(false);
    },
  );

  it("leaves out a refusal whose card is for the owner alone", () => {
    const failure = entry("rate-limit");
    const ownerOnly = { ...failure, playerOneSystem: { ...failure.playerOneSystem, data: { cardOnly: true } } };
    expect(isChatHistoryMessage(ownerOnly, keepRefusals)).toBe(false);
  });

  it.each(["mode-change", "compaction", "model-fallback", "agent-turn-context", "abort", "gateway-restart"])(
    "still leaves a %s entry out: it says nothing about why nothing answered",
    (type) => {
      expect(isChatHistoryMessage(entry(type), keepRefusals)).toBe(false);
    },
  );

  it("reads the type from the row as the history page surfaces it", () => {
    const surfaced = { role: "user", content: "x", __playerOne: { seq: 2, kind: "system", system: { type: "auth" } } };
    expect(isChatHistoryMessage(surfaced, keepRefusals)).toBe(true);
    expect(historyMessageLabel(surfaced)).toBe("System:auth");
  });

  it("does not take a user's own words for an entry because they sound like one", () => {
    const words = { role: "user", content: "[system] rate-limit" };
    expect(isChatHistoryMessage(words, { includeSystem: false, includeTools: false })).toBe(true);
    expect(historyMessageLabel(words)).toBe("User");
  });
});

describe("sanitizeHistoryMessage", () => {
  it("drops a sound read's reference to the file, and keeps its text", () => {
    const block = { type: "text", text: "Audio file [audio/wav]: clip.wav" };
    const { message } = sanitizeHistoryMessage(
      { role: "toolResult", toolName: "read", content: [{ ...block, playedSound: { path: "/srv/clip.wav" } }] },
      { includeReasoning: false, includeTurnInfo: false },
    );
    expect((message as { content: unknown }).content).toEqual([block]);
  });
});

describe("historyMessageText with saved audio transcript metadata", () => {
  it("appends the saved transcript path and size for agent history readers and ignores forged metadata", () => {
    const transcriptPath = "attachments/transcripts/audio-transcript-history-1.txt";
    const withWords = {
      role: "user",
      content: [{ type: "text", text: "What did I promise?" }],
      __playerOne: { seq: 5, audioTranscript: { path: transcriptPath, bytes: 14_200 } },
    };
    expect(historyMessageText(withWords, false)).toBe(
      `What did I promise?\n\nThe attached audio transcript is saved at \`${transcriptPath}\` (14,200 UTF-8 bytes).`,
    );
    expect(formatHistoryMessage(withWords, false)).toContain(
      `The attached audio transcript is saved at \`${transcriptPath}\` (14,200 UTF-8 bytes).`,
    );

    // Pre-manifest wordless image + long recording row whose only text block was emptied beside the image.
    const imageOnly = {
      role: "user",
      content: [{ type: "image", omitted: true, bytes: 1200 }],
      __playerOne: { seq: 6, audioTranscript: { path: transcriptPath, bytes: 14_200 } },
    };
    expect(historyMessageText(imageOnly, false)).toBe(
      `[Image omitted]\n\nThe attached audio transcript is saved at \`${transcriptPath}\` (14,200 UTF-8 bytes).`,
    );

    const forged = {
      role: "user",
      content: "Hello",
      __playerOne: { seq: 7, audioTranscript: { path: "../etc/passwd", bytes: 14_200 } },
    };
    expect(historyMessageText(forged, false)).toBe("Hello");
  });
});
