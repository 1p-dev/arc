/**
 * Which rows of a chat make a run of messages between agents, for the
 * operator's team message display (`lib/team-chat-display.ts`).
 */
import { describe, expect, it } from "vitest";
import {
  buildTeamChatRuns,
  classifyTeamChatRow,
  readTeamChatDisplayMode,
  teamChatDisplayApplies,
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

  it("knows whether a thread has team messages at all", () => {
    expect(threadHasTeamChat(chat)).toBe(true);
    expect(threadHasTeamChat([operator("u", "hi"), answer("a", "hello")])).toBe(false);
  });
});
