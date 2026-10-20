/**
 * The sticky public marks fail closed when `1p.db` cannot be read (review of
 * audit item A3, round 2, N1): a reader takes every chat as public, while the
 * search index's lasting flag records no guess. What the reader is told then
 * names the outage, and the operator's own rows are not called a visitor's
 * (round 3, N2). The database and jail status are stubbed at their seams.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentJailStatus } from "../agents/policy/local-resource-principal.js";

const jail = vi.hoisted(() => ({ status: "not_jailed" as AgentJailStatus }));

vi.mock("../player-one-db/database.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../player-one-db/database.js")>()),
  getPlayerOneDb: () => {
    throw new Error("database is locked");
  },
}));
vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  isAgentJailed: () => jail.status !== "not_jailed",
  readAgentJailStatus: () => jail.status,
}));

import { createAgentToAgentPolicy, createSessionVisibilityGuard } from "../agents/tools/sessions-access.js";
import { projectPublicChatMessage, publicChatMessageLabel } from "../agents/tools/sessions-public-chat.js";
import { gateChatRead } from "../agents/tools/transcript-read-gate.js";
import { admitChatHits, describeChatHits } from "../search/chat-hit-access.js";
import { isMarkedPublicChat, resetPublicChatMarksForTests, wasAgentEverPublic } from "./public-chat-marks.js";
import { isRecordedPublicChat, publicChatAccess } from "./public-chat.js";

const OWN_CHAT = "agent:main:aa:1";
const OPERATOR_ROW = {
  type: "session_message",
  session_key: OWN_CHAT,
  message_role: "user",
  message_speaker: "operator",
  body: "what did I decide about the release?",
};

afterEach(() => {
  resetPublicChatMarksForTests();
  jail.status = "not_jailed";
});

describe("an unreadable mark store", () => {
  it("makes a reader take a chat, and a transcript by file, as public", () => {
    expect(isMarkedPublicChat("agent:writer:aa:1")).toBe(true);
    expect(wasAgentEverPublic("writer")).toBe(true);
    expect(publicChatAccess({ requesterAgentId: "main", sessionKey: "agent:writer:aa:1", optIn: false })).toBe(
      "hidden",
    );
    expect(publicChatAccess({ requesterAgentId: "main", sessionKey: "agent:writer:aa:1", optIn: true })).toBe("fenced");
  });

  it("records no guess in the search index's flag", () => {
    expect(isMarkedPublicChat("agent:writer:aa:1", false)).toBe(false);
    expect(isRecordedPublicChat("agent:writer:aa:1")).toBe(false);
  });
});

describe("what a reader is told during an outage (round 3, N2)", () => {
  it("a refusal names the store that cannot be read, not a public agent", async () => {
    const gate = gateChatRead({ requesterAgentId: "main", sessionKey: OWN_CHAT, optIn: false });
    expect(gate.kind).toBe("refused");
    const transcript = gate.kind === "refused" ? gate.error : "";
    expect(transcript).toMatch(/the record of which chats are public cannot be read/);
    expect(transcript).toMatch(/Pass publicChats: true/);
    expect(transcript).not.toMatch(/public chat of sandboxed agent/);

    const guard = await createSessionVisibilityGuard({
      action: "history",
      requesterSessionKey: "agent:main:main",
      visibility: "agent",
      a2aPolicy: createAgentToAgentPolicy({}),
    });
    const verdict = guard.check(OWN_CHAT);
    expect(verdict).toMatchObject({ allowed: false, reason: "public_chat" });
    const session = "error" in verdict ? String(verdict.error) : "";
    expect(session).toMatch(/^This session is treated as a public chat for now: the record of which chats/);
    expect(session).not.toMatch(/public chat of sandboxed agent/);
  });

  it("an unreadable registry is named too, and so is a reader it cannot place", () => {
    jail.status = "unknown";
    const harness = gateChatRead({ requesterAgentId: null, sessionKey: OWN_CHAT, optIn: false });
    expect(harness.kind === "refused" && harness.error).toMatch(
      /the agent registry cannot say whether agent "main" is a public sandboxed agent/,
    );
    const reader = gateChatRead({ requesterAgentId: "main", sessionKey: "agent:support:aa:1", optIn: true });
    expect(reader.kind === "refused" && reader.error).toMatch(
      /cannot say whether the reading agent is a public sandboxed agent, so it reads only its own chats/,
    );
  });

  it("a jailed reader is told the chat is another agent's, and a real public chat keeps its wording", () => {
    jail.status = "jailed";
    const jailed = gateChatRead({ requesterAgentId: "support", sessionKey: OWN_CHAT, optIn: true });
    expect(jailed.kind === "refused" && jailed.error).toBe(
      `This transcript is agent "main"'s chat, and a public sandboxed agent reads only its own chats.`,
    );
    const harness = gateChatRead({ requesterAgentId: null, sessionKey: "agent:support:aa:1", optIn: false });
    expect(harness.kind === "refused" && harness.error).toMatch(
      /^This transcript is a public chat of sandboxed agent "support": strangers' words/,
    );
  });

  it("on opt-in, the operator's own rows are unverified, fenced, never a visitor's", () => {
    const message = { role: "user", content: "what did I decide about the release?" };
    expect(publicChatMessageLabel(message, OWN_CHAT)).toBe("User (unverified)");
    const projected = projectPublicChatMessage(message, OWN_CHAT) as { speaker: string; content: string };
    expect(projected.speaker).toBe("User (unverified)");
    expect(projected.content).toMatch(
      /From: User \(unverified\), in a chat of agent main treated as public \(unverified\)/,
    );
    expect(projected.content).not.toMatch(/From: [^\n]*(visitor|sandboxed agent)/i);

    const [admitted] = admitChatHits([OPERATOR_ROW], { requesterAgentId: "main", publicChats: true });
    expect(admitted.speaker).toMatchObject({
      kind: "unverified",
      label: "user (unverified)",
      publicChat: true,
      publicChatUnverified: true,
      untrusted: true,
    });
    const [described] = describeChatHits([OPERATOR_ROW]);
    expect(described.speaker).toMatchObject({ kind: "unverified", label: "user (unverified)", untrusted: true });
  });

  it("a channel's row stays its external sender's, and a definite record still says visitor", () => {
    const channelChat = "agent:main:telegram:default:direct:4477";
    expect(publicChatMessageLabel({ role: "user", content: "hi" }, channelChat)).toBe(
      "External sender via telegram 4477",
    );
    // The search index's flag is a record, not a guess.
    const [flagged] = admitChatHits([{ ...OPERATOR_ROW, public_chat: true }], {
      requesterAgentId: "main",
      publicChats: true,
    });
    expect(flagged.speaker).toMatchObject({ kind: "visitor", publicChat: true });
    expect(flagged.speaker?.publicChatUnverified).toBeUndefined();
  });
});
