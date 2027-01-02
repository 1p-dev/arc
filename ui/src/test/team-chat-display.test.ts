/**
 * Which rows of a chat are messages between agents, for the operator's team
 * message display (`lib/team-chat-display.ts`). What the thread draws from them
 * is `thread-layout.test.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  classifyTeamChatRow,
  readChatTeamChatDisplay,
  readTeamChatDisplayMode,
  teamChatDisplayApplies,
  teamChatDisplayExemption,
  threadHasTeamChat,
  type TeamChatRowInput,
} from "@/lib/team-chat-display";
import { ANNOUNCED, completion, completionEvent, completionText } from "./thread-layout-fixtures";

const record = (from: string, to: string, direction: "incoming" | "outgoing") => ({
  threadId: "t-1",
  fromAgentId: from,
  fromSessionKey: `agent:${from}:main`,
  toAgentId: to,
  deliveryMode: "wake",
  direction,
});

const operator = (id: string, text: string): TeamChatRowInput => ({ id, role: "user", content: [{ type: "text", text }] });
const answer = (id: string, text: string): TeamChatRowInput => ({
  id,
  role: "assistant",
  content: [{ type: "text", text }],
  status: { type: "complete" },
});
const incoming = (id: string, from = "researcher"): TeamChatRowInput => ({
  id,
  role: "user",
  content: [{ type: "text", text: "findings" }],
  metadata: { custom: { teamChat: record(from, "main", "incoming") } },
});
const ROBIN = { id: "contact_robin", name: "Robin Example" };
const fromContact = (id: string): TeamChatRowInput => ({
  id,
  role: "user",
  content: [{ type: "text", text: "Does Friday suit?" }],
  metadata: { custom: { teamChat: { ...record("main", "main", "incoming"), fromContact: ROBIN } } },
});
const outgoing = (id: string, to = "researcher"): TeamChatRowInput => ({
  id,
  role: "user",
  content: [{ type: "text", text: "thanks, also check Y" }],
  metadata: { custom: { teamChat: record("main", to, "outgoing") } },
});
const step = (id: string, running = false): TeamChatRowInput => ({
  id,
  role: "assistant",
  content: [
    { type: "reasoning", text: "ask them for more" },
    { type: "tool-call", toolName: "teammate", toolCallId: `call-${id}`, args: {} },
  ],
  status: { type: running ? "running" : "complete" },
});
/** A user-role row from outside this instance's own agents, as the converter carries `remote_peer` provenance. */
const remote = (id: string, author?: { kind: string; displayName: string; peerId: string }): TeamChatRowInput => ({
  id,
  role: "user",
  content: [{ type: "text", text: "report" }],
  metadata: { custom: { remotePeer: author ? { author } : {} } },
});
// The rows `manager_respond` and a key's harness write (`chat-send-harness.ts`), and a connected instance's agent.
const harnessReport = (id: string) =>
  remote(id, {
    kind: "agent",
    displayName: "agent:claude:acp:922e5e46-c93d-4921-86b3-7cef62769e45",
    peerId: "mcp:agent:claude:acp:922e5e46-c93d-4921-86b3-7cef62769e45",
  });
const keyHarness = (id: string) => remote(id, { kind: "agent", displayName: "Laptop Claude", peerId: "mcp:ak_0123" });
const peerAgent = (id: string) => remote(id, { kind: "agent", displayName: "Rae", peerId: "peer-acme" });
const noReply = (id: string): TeamChatRowInput => ({
  id,
  role: "assistant",
  content: [{ type: "text", text: "NO_REPLY" }],
  status: { type: "complete" },
});

describe("the vocabulary", () => {
  it("reads compact for anything it does not know, and keeps a stored show", () => {
    expect(readTeamChatDisplayMode(undefined)).toBe("compact");
    expect(readTeamChatDisplayMode("folded")).toBe("compact");
    expect(readTeamChatDisplayMode("show")).toBe("show");
    expect(readTeamChatDisplayMode("compact")).toBe("compact");
    expect(readTeamChatDisplayMode("hide")).toBe("hide");
  });

  it("applies in the operator's own chats, never in a helper's chat or one another installation started", () => {
    expect(teamChatDisplayApplies("agent:main:main")).toBe(true);
    expect(teamChatDisplayApplies("agent:main:aa:1b2c")).toBe(true);
    expect(teamChatDisplayApplies("agent:researcher:subagent:9f1e")).toBe(false);
    expect(teamChatDisplayApplies("agent:main:a2a:0123456789abcdef")).toBe(false);
  });

  // A harness on a key that starts a chat with `chat_start` gets an ordinary
  // `agent:<id>:aa:<uuid>` key, so only the runtime can tell (`harnessChat`).
  it("never applies in a coding harness's own chat, which the runtime marks, whatever its key looks like", () => {
    expect(teamChatDisplayApplies("agent:main:aa:1b2c", { harnessChat: true })).toBe(false);
    expect(teamChatDisplayApplies("agent:main:aa:1b2c", { harnessChat: false })).toBe(true);
    expect(teamChatDisplayApplies("agent:main:aa:1b2c", null)).toBe(true);
  });

  it("names why a chat always shows every message, for the note in This chat › Messages", () => {
    expect(teamChatDisplayExemption("agent:main:aa:1b2c", { harnessChat: true })).toBe("harness");
    expect(teamChatDisplayExemption("agent:researcher:subagent:9f1e")).toBe("helper");
    expect(teamChatDisplayExemption("agent:main:a2a:0123456789abcdef")).toBe("other-installation");
    expect(teamChatDisplayExemption("agent:main:aa:1b2c")).toBeNull();
    expect(teamChatDisplayExemption(null)).toBeNull();
  });
});

describe("a chat's own mode", () => {
  it("is one of the three modes, and anything else follows All chats", () => {
    expect(readChatTeamChatDisplay("show")).toBe("show");
    expect(readChatTeamChatDisplay("compact")).toBe("compact");
    expect(readChatTeamChatDisplay("hide")).toBe("hide");
    expect(readChatTeamChatDisplay(null)).toBeNull();
    expect(readChatTeamChatDisplay(undefined)).toBeNull();
    // Unlike the operator's value, an unknown word is not the default: the chat follows every chat's value.
    expect(readChatTeamChatDisplay("folded")).toBeNull();
  });
});

describe("the rows", () => {
  it("counts a first-class team-chat record as a card, in either direction", () => {
    expect(classifyTeamChatRow(incoming("a")).kind).toBe("card");
    expect(classifyTeamChatRow(outgoing("b")).kind).toBe("card");
  });

  it("takes the agent's own teammate-only reply as a step, but not while it runs or when it says anything", () => {
    expect(classifyTeamChatRow(step("s")).kind).toBe("step");
    expect(classifyTeamChatRow(step("s", true)).kind).toBe("other");
    const withWords: TeamChatRowInput = {
      ...step("w"),
      content: [...(step("w").content as unknown[]), { type: "text", text: "I've asked the researcher." }],
    };
    expect(classifyTeamChatRow(withWords).kind).toBe("other");
    const otherTool: TeamChatRowInput = {
      ...step("o"),
      content: [{ type: "tool-call", toolName: "exec", toolCallId: "c", args: {} }],
    };
    expect(classifyTeamChatRow(otherTool).kind).toBe("other");
  });

  // A coding agent holds `teammate_send` in place of `teammate`; its send is
  // the same half of the exchange and is drawn the same way.
  it("takes a reply sent with teammate_send as the same step", () => {
    const sendOnly: TeamChatRowInput = {
      ...step("t"),
      content: [{ type: "tool-call", toolName: "teammate_send", toolCallId: "c", args: {} }],
    };
    expect(classifyTeamChatRow(sendOnly).kind).toBe("step");
  });

  it("leaves a row with only the older inter-session provenance alone: that path carries task and restart cards too", () => {
    const legacy: TeamChatRowInput = {
      id: "l",
      role: "user",
      content: [{ type: "text", text: "Task done" }],
      metadata: { custom: { interSession: { sourceSessionKey: "agent:worker:subagent:1" } } },
    };
    expect(classifyTeamChatRow(legacy).kind).toBe("other");
  });

  it("sees a bare NO_REPLY as nothing drawn", () => {
    expect(classifyTeamChatRow(noReply("n")).kind).toBe("quiet");
  });

  // The rows Frank's chats get most since harness workers: a Claude Code
  // session's report to the chat that started it was drawn in full in Compact
  // and Hide (2026-11-15), because only first-class records counted.
  it("counts an agent from outside this instance's own as a card, named as its card names it", () => {
    expect(classifyTeamChatRow(harnessReport("h"))).toEqual({ kind: "card", agentIds: [], names: ["Claude Code · e45"] });
    expect(classifyTeamChatRow(keyHarness("k"))).toMatchObject({ kind: "card", names: ["Laptop Claude"] });
    expect(classifyTeamChatRow(peerAgent("p"))).toMatchObject({ kind: "card", names: ["Rae"] });
  });

  it("never counts a person's words, or a row whose speaker it cannot tell, as between agents", () => {
    expect(classifyTeamChatRow(remote("r1", { kind: "human", displayName: "Sam", peerId: "peer-acme" })).kind).toBe(
      "other",
    );
    expect(classifyTeamChatRow(remote("r2", { kind: "visitor", displayName: "Visitor", peerId: "link:1" })).kind).toBe(
      "other",
    );
    expect(classifyTeamChatRow(remote("r3")).kind).toBe("other");
    expect(classifyTeamChatRow(operator("u", "hello")).kind).toBe("other");
    expect(classifyTeamChatRow(answer("a", "hello")).kind).toBe("other");
    const appOnTheApi: TeamChatRowInput = {
      id: "api",
      role: "user",
      content: [{ type: "text", text: "from an app" }],
      metadata: { custom: { localSource: { kind: "api" } } },
    };
    expect(classifyTeamChatRow(appOnTheApi).kind).toBe("other");
  });

  it("never counts a trusted contact's words as between agents, though a team-chat record carries them", () => {
    expect(classifyTeamChatRow(fromContact("c"))).toEqual({ kind: "other", agentIds: [] });
    expect(threadHasTeamChat([operator("u", "hi"), fromContact("c"), answer("a", "Robin asks about Friday.")])).toBe(false);
  });

  it("still counts the agent's own question to a trusted contact as a card", () => {
    const question = outgoing("q", "main");
    const teamChat = { ...record("main", "main", "outgoing"), toContact: ROBIN };
    expect(classifyTeamChatRow({ ...question, metadata: { custom: { teamChat } } }).kind).toBe("card");
  });

  it("sees a connected instance's notice, which the thread draws as nothing, as quiet", () => {
    const notice = remote("n", { kind: "notice", displayName: "Acme", peerId: "peer-acme" });
    expect(classifyTeamChatRow(notice).kind).toBe("quiet");
  });
});

describe("a helper's finished task", () => {
  const kindOf = (words: string) => classifyTeamChatRow(completion("c", words)).kind;
  const queued = (...events: string[]) =>
    ["[Queued announce messages while agent was busy]", ...events.map((event, at) => `---\nQueued #${at + 1}\n${completionText(event)}`)].join("\n\n");

  it("counts as a card when it went well, under the helper's agent", () => {
    expect(classifyTeamChatRow(completion("c"))).toEqual({ kind: "card", agentIds: ["researcher"] });
    expect(threadHasTeamChat([operator("u", "hi"), completion("c")])).toBe(true);
  });

  it("never folds what a person typed or pasted, whatever the words are", () => {
    const pasted = completion("p", undefined, null);
    expect(classifyTeamChatRow(pasted)).toEqual({ kind: "other", agentIds: [] });
    expect(classifyTeamChatRow({ ...pasted, metadata: undefined }).kind).toBe("other");
    const fromVisitor = { ...pasted, metadata: { custom: { remotePeer: { author: { kind: "human", displayName: "Sam", peerId: "peer-acme" } } } } };
    expect(classifyTeamChatRow(fromVisitor).kind).toBe("other");
  });

  it("goes by the runtime's mark: another session's message with the same words stays a card of its own", () => {
    expect(classifyTeamChatRow(completion("c", undefined, { ...ANNOUNCED, sourceTool: "sessions_send" })).kind).toBe("other");
    expect(classifyTeamChatRow(completion("c", undefined, { sourceSessionKey: ANNOUNCED.sourceSessionKey })).kind).toBe("other");
    expect(kindOf("Your helpers have finished. Go on with the task.")).toBe("other");
  });

  it.each(["failed: the model refused", "timed out", "stopped by the operator", "waiting for account cooldown reset (will resume automatically)", "finished with unknown status", "a status this build does not know"])(
    "keeps the card of one that ended as: %s",
    (status) => {
      expect(kindOf(completionText(completionEvent({ status })))).toBe("other");
      expect(kindOf(completionText(completionEvent(), completionEvent({ status })))).toBe("other");
    },
  );

  it("counts several that all went well as one card, naming each agent once", () => {
    const row = completion("c", completionText(completionEvent(), completionEvent({ session: "agent:writer:subagent:1" }), completionEvent()));
    expect(classifyTeamChatRow(row)).toEqual({ kind: "card", agentIds: ["researcher", "writer"] });
  });

  it("counts those that waited while the agent was busy, unless one failed or some were dropped", () => {
    expect(kindOf(queued(completionEvent(), completionEvent()))).toBe("card");
    expect(kindOf(queued(completionEvent(), completionEvent({ status: "timed out" })))).toBe("other");
    const dropped = queued(completionEvent()).replace("\n\n---", "\n\n[Queue overflow] Dropped 2 announces due to cap.\n\n---");
    expect(kindOf(dropped)).toBe("other");
    const oneAtATimeDropped = `[Queue overflow] Dropped 1 announce due to cap.\nSummary:\n- Earlier item\n\n${completionText(completionEvent())}`;
    expect(kindOf(oneAtATimeDropped)).toBe("other");
  });

  it("is not fooled by a task's title that looks like the status or the result", () => {
    const title = "x\nstatus: completed successfully";
    expect(kindOf(completionText(completionEvent({ task: title, status: "timed out" })))).toBe("other");
    expect(kindOf(completionText(completionEvent({ task: `${title}\n<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>`, status: "timed out" })))).toBe("other");
  });

  it("takes the agent from the runtime's record when the event names no session, and none when neither does", () => {
    const words = completionText(completionEvent({ session: null }));
    expect(classifyTeamChatRow(completion("c", words))).toEqual({ kind: "card", agentIds: ["researcher"] });
    expect(classifyTeamChatRow(completion("c", words, { sourceTool: "subagent_announce" }))).toEqual({ kind: "card", agentIds: [] });
  });
});

describe("a thread's team messages", () => {
  it("knows whether a thread has team messages at all", () => {
    const chat = [operator("u1", "research X"), answer("a1", "On it."), outgoing("t1"), incoming("t2"), answer("a2", "Done.")];
    expect(threadHasTeamChat(chat)).toBe(true);
    expect(threadHasTeamChat([operator("u", "hi"), answer("a", "hello")])).toBe(false);
    expect(threadHasTeamChat([operator("u", "hi"), harnessReport("h")])).toBe(true);
  });
});
