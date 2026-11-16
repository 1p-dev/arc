/**
 * Which rows of a chat make a run of messages between agents, for the
 * operator's team message display (`lib/team-chat-display.ts`).
 */
import { describe, expect, it } from "vitest";
import {
  buildTeamChatRuns,
  classifyTeamChatRow,
  readChatTeamChatDisplay,
  readTeamChatDisplayMode,
  teamChatDisplayApplies,
  teamChatDisplayExemption,
  threadHasTeamChat,
  type TeamChatRowInput,
} from "@/lib/team-chat-display";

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
  it("reads show for anything it does not know: the default changes nothing", () => {
    expect(readTeamChatDisplayMode(undefined)).toBe("show");
    expect(readTeamChatDisplayMode("folded")).toBe("show");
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
    expect(readChatTeamChatDisplay("compact")).toBe("compact");
    expect(readChatTeamChatDisplay("hide")).toBe("hide");
    expect(readChatTeamChatDisplay(null)).toBeNull();
    expect(readChatTeamChatDisplay(undefined)).toBeNull();
    // Unlike the operator's value, an unknown word is not "show": the chat follows every chat's value.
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

  it("sees a connected instance's notice, which the thread draws as nothing, as quiet", () => {
    const notice = remote("n", { kind: "notice", displayName: "Acme", peerId: "peer-acme" });
    expect(classifyTeamChatRow(notice).kind).toBe("quiet");
  });
});

describe("the runs", () => {
  const chat = [
    operator("u1", "research X"),
    answer("a1", "On it."),
    outgoing("t1"),
    incoming("t2"),
    noReply("q1"),
    step("s1"),
    outgoing("t3"),
    incoming("t4"),
    answer("a2", "Here is what we found."),
  ];

  it("folds consecutive team rows into one run known by its first row, counting only the cards", () => {
    const runs = buildTeamChatRuns(chat, "main");
    const run = runs.get("t1");
    expect(run).toMatchObject({ headId: "t1", count: 4, agentIds: ["main", "researcher"] });
    expect(run?.memberIds).toEqual(["t1", "t2", "q1", "s1", "t3", "t4"]);
    for (const id of run?.memberIds ?? []) expect(runs.get(id)).toBe(run);
    for (const id of ["u1", "a1", "a2"]) expect(runs.has(id)).toBe(false);
  });

  it("extends the same run when a new card arrives: same head, one more", () => {
    const before = buildTeamChatRuns(chat.slice(0, 8), "main").get("t1");
    const after = buildTeamChatRuns([...chat.slice(0, 8), incoming("t5")], "main").get("t1");
    expect(before?.count).toBe(4);
    expect(after).toMatchObject({ headId: "t1", count: 5 });
  });

  it("starts a new run after anything the operator sees, and names every agent, the chat's own first", () => {
    const runs = buildTeamChatRuns(
      [incoming("t1", "writer"), answer("a1", "Noted."), incoming("t2", "researcher"), outgoing("t3", "writer")],
      "main",
    );
    expect(runs.get("t1")).toMatchObject({ headId: "t1", count: 1, agentIds: ["main", "writer"] });
    expect(runs.get("t2")).toMatchObject({ headId: "t2", count: 2, agentIds: ["main", "researcher", "writer"] });
  });

  it("does not make a run of steps alone, and a quiet row never starts one", () => {
    const runs = buildTeamChatRuns([noReply("q"), step("s1"), answer("a", "done")], "main");
    expect(runs.size).toBe(0);
  });

  it("folds a harness's reports with the manager's own steps, naming the chat's agent and the harness", () => {
    const runs = buildTeamChatRuns(
      [operator("u1", "fix the bug"), step("s1"), harnessReport("h1"), keyHarness("h2"), answer("a1", "Fixed.")],
      "main",
    );
    expect(runs.get("s1")).toMatchObject({
      headId: "s1",
      count: 2,
      agentIds: ["main"],
      names: ["Claude Code · e45", "Laptop Claude"],
      memberIds: ["s1", "h1", "h2"],
    });
    expect(runs.has("a1")).toBe(false);
    expect(threadHasTeamChat([operator("u", "hi"), harnessReport("h")])).toBe(true);
  });

  it("knows whether a thread has team messages at all", () => {
    expect(threadHasTeamChat(chat)).toBe(true);
    expect(threadHasTeamChat([operator("u", "hi"), answer("a", "hello")])).toBe(false);
  });
});
