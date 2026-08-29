import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const jobs = vi.hoisted(() => ({
  job: null as unknown,
  runs: [] as Array<Record<string, unknown>>,
  tasks: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../easyclaw/src/jobs/store/jobs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/jobs/store/jobs.js")>()),
  getJob: async () => jobs.job,
}));

vi.mock("../../easyclaw/src/jobs/store/runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/jobs/store/runs.js")>()),
  listRuns: async () => jobs.runs,
}));

vi.mock("../../easyclaw/src/jobs/store/tasks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/jobs/store/tasks.js")>()),
  listTasks: async () => jobs.tasks,
}));

const { formatTeammatePost, resolveJobAgentSession } = await import(
  "../../easyclaw/src/agents/team-chat/teammate-post.js"
);
const { bindTeammatePost, bindTeammateSend } = await import(
  "../../easyclaw/src/agents/team-chat/teammate-runtime-bindings.js"
);

/**
 * CHUNK 13 PIN -- how a teammate message finds the session it should land in.
 *
 * `resolveJobAgentSession` is the routing decision behind `teammate_message`:
 * given a job and an agent, which live session is that agent's? Getting it
 * wrong does not throw -- it delivers someone's message into the wrong
 * conversation, or silently nowhere, which is the worst shape of bug for a
 * team-chat feature to have.
 *
 * The two ordering rules are the substance and neither is obvious from the
 * signature: a coordinator prefers its own recorded session and falls back to
 * the most RECENT run that has one; a worker prefers a CLAIMED task over any
 * other, and the most recently claimed among those.
 */

beforeEach(() => {
  jobs.job = null;
  jobs.runs = [];
  jobs.tasks = [];
});

afterEach(() => {
  vi.clearAllMocks();
});

function job(coordinator: { agentId: string; sessionKey?: string }) {
  return { team: { coordinator } };
}

describe("resolveJobAgentSession", () => {
  it("returns nothing when the job is gone", async () => {
    expect(await resolveJobAgentSession("missing", "ada")).toBeUndefined();
  });

  it("prefers the coordinator's own recorded session", async () => {
    jobs.job = job({ agentId: "coordinator", sessionKey: "coord-session" });
    jobs.runs = [{ coordinatorSessionKey: "older-run" }];
    expect(await resolveJobAgentSession("j1", "coordinator")).toBe("coord-session");
  });

  it("falls back to the most RECENT run that recorded one", async () => {
    // Runs are in creation order and the newest wins, so a coordinator that
    // reconnected lands in the conversation it is actually in.
    jobs.job = job({ agentId: "coordinator" });
    jobs.runs = [
      { coordinatorSessionKey: "run-1" },
      { coordinatorSessionKey: "run-2" },
      {},
    ];
    expect(await resolveJobAgentSession("j1", "coordinator")).toBe("run-2");
  });

  it("returns nothing for a coordinator with no session anywhere", async () => {
    jobs.job = job({ agentId: "coordinator" });
    jobs.runs = [{}, {}];
    expect(await resolveJobAgentSession("j1", "coordinator")).toBeUndefined();
  });

  it("prefers a CLAIMED task over a newer unclaimed one", async () => {
    // The rule that matters: recency alone would route to the unclaimed task
    // and the message would sit in a session nobody is working in.
    jobs.job = job({ agentId: "coordinator" });
    jobs.tasks = [
      { assignedTo: "ada", sessionKey: "claimed", status: "claimed", claimedAt: "2026-01-01" },
      { assignedTo: "ada", sessionKey: "newer-open", status: "open", createdAt: "2026-06-01" },
    ];
    expect(await resolveJobAgentSession("j1", "ada")).toBe("claimed");
  });

  it("among claimed tasks takes the most recently claimed", async () => {
    jobs.job = job({ agentId: "coordinator" });
    jobs.tasks = [
      { assignedTo: "ada", sessionKey: "older", status: "claimed", claimedAt: "2026-01-01" },
      { assignedTo: "ada", sessionKey: "newest", status: "claimed", claimedAt: "2026-09-01" },
    ];
    expect(await resolveJobAgentSession("j1", "ada")).toBe("newest");
  });

  it("ignores other agents' tasks and tasks with no session", async () => {
    jobs.job = job({ agentId: "coordinator" });
    jobs.tasks = [
      { assignedTo: "bob", sessionKey: "not-mine", status: "claimed", claimedAt: "2026-09-01" },
      { assignedTo: "ada", status: "claimed", claimedAt: "2026-09-02" },
      { assignedTo: "ada", sessionKey: "mine", status: "open", createdAt: "2026-01-01" },
    ];
    expect(await resolveJobAgentSession("j1", "ada")).toBe("mine");
  });
});

describe("formatTeammatePost", () => {
  it("puts a subject above the body, separated by a blank line", () => {
    expect(formatTeammatePost("Subject", "Body")).toBe("Subject\n\nBody");
  });

  it("drops an absent or blank subject rather than emitting a leading gap", () => {
    for (const subject of [undefined, "", "   "]) {
      expect(formatTeammatePost(subject, "  Body  ")).toBe("Body");
    }
  });

  it("trims both halves", () => {
    expect(formatTeammatePost("  Subject  ", "\n Body \n")).toBe("Subject\n\nBody");
  });
});

describe("the runtime bindings", () => {
  it("threads the channel context onto every send, without touching the caller's fields", () => {
    const calls: Array<Record<string, unknown>> = [];
    const send = bindTeammateSend(
      (async (params: Record<string, unknown>) => {
        calls.push(params);
        return {} as never;
      }) as never,
      {
        messageChannel: "telegram",
        agentAccountId: "acct-1",
        messageTo: "chat-9",
        messageThreadId: 42,
        groupId: null,
        teamChatChain: { id: "chain-1", hop: 2 },
      },
    );

    void send({ fromSessionKey: "a", targetSessionKey: "b", message: "hi" });

    expect(calls[0]).toMatchObject({
      fromSessionKey: "a",
      targetSessionKey: "b",
      message: "hi",
      channel: "telegram",
      accountId: "acct-1",
      to: "chat-9",
      threadId: 42,
      teamChatChain: { id: "chain-1", hop: 2 },
    });
    // A null group is absence, not a value to forward.
    expect(calls[0]!.groupId).toBeUndefined();
  });

  it("gives post only the chain, since a post has no channel delivery", () => {
    const calls: Array<Record<string, unknown>> = [];
    const post = bindTeammatePost(
      (async (params: Record<string, unknown>) => {
        calls.push(params);
        return {} as never;
      }) as never,
      { messageChannel: "telegram", teamChatChain: { id: "chain-1", hop: 1 } },
    );

    void post({ fromSessionKey: "a", targetSessionKey: "b", message: "hi" });

    expect(calls[0]).toMatchObject({ teamChatChain: { id: "chain-1", hop: 1 } });
    expect(calls[0]!.channel).toBeUndefined();
  });
});
