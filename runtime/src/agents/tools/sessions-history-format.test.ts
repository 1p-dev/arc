import { describe, expect, it } from "vitest";
import { buildMcpHarnessRemoteAuthor } from "../../sessions/remote-author.js";
import { OTHER_SPEAKERS } from "../../test-helpers/typed-entry-transcript.js";
import { formatHistoryMessageHeader, historyMessageLabel } from "./sessions-history-format.js";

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
