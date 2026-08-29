import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  appendMessage: vi.fn(),
  getJob: vi.fn(),
  listTasks: vi.fn(),
  resolveJobAgentSession: vi.fn(),
}));

vi.mock("../../easyclaw/src/jobs/store/mailbox.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/jobs/store/mailbox.js")>()),
  appendMessage: mocks.appendMessage,
}));

vi.mock("../../easyclaw/src/jobs/store/jobs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/jobs/store/jobs.js")>()),
  getJob: mocks.getJob,
}));

vi.mock("../../easyclaw/src/jobs/store/tasks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/jobs/store/tasks.js")>()),
  listTasks: mocks.listTasks,
}));

vi.mock("../../easyclaw/src/agents/team-chat/teammate-post.js", async () => {
  const actual = await vi.importActual<typeof import("../../easyclaw/src/agents/team-chat/teammate-post.js")>(
    "../../easyclaw/src/agents/team-chat/teammate-post.js",
  );
  return {
    ...actual,
    resolveJobAgentSession: mocks.resolveJobAgentSession,
  };
});

import { createTeammateBroadcastTool } from "../../easyclaw/src/agents/team-chat/tools/teammate-broadcast.js";
import { createTeammateMessageTool } from "../../easyclaw/src/agents/team-chat/tools/teammate-message.js";

const job = {
  id: "job-1",
  team: {
    coordinator: { agentId: "coordinator", sessionKey: "agent:coordinator:job-1" },
    members: [
      { agentId: "sender" },
      { agentId: "worker" },
      { agentId: "reviewer" },
    ],
  },
};

beforeEach(() => {
  mocks.appendMessage.mockReset().mockResolvedValue(undefined);
  mocks.getJob.mockReset().mockResolvedValue(job);
  mocks.listTasks.mockReset().mockResolvedValue([]);
  mocks.resolveJobAgentSession.mockReset().mockImplementation(async (_jobId, agentId) =>
    agentId === "worker" || agentId === "reviewer" || agentId === "coordinator"
      ? `agent:${agentId}:job-1`
      : undefined,
  );
});

describe("job teammate delivery", () => {
  it("wakes a direct recipient through canonical team-chat send and keeps the audit row", async () => {
    const send = vi.fn().mockResolvedValue({
      status: "accepted",
      runId: "run-1",
      threadId: "thread-1",
      teamChatMessages: [{ message: "Status\n\nPlease review", teamChat: { direction: "outgoing" } }],
    });
    const tool = createTeammateMessageTool("sender", "agent:sender:job-1", send);

    const result = await tool.execute("message-1", {
      jobId: "job-1",
      taskId: "task-1",
      toAgentId: "worker",
      subject: "Status",
      body: "Please review",
    });

    expect(mocks.appendMessage).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      fromSessionKey: "agent:sender:job-1",
      targetSessionKey: "agent:worker:job-1",
      message: "Status\n\nPlease review",
      jobId: "job-1",
      taskId: "task-1",
      idempotencyKey: "legacy-teammate-message:message-1",
    });
    expect(JSON.parse(result.content[0]?.text ?? "{}")).toMatchObject({
      status: "accepted",
      messageId: "message-1",
      runId: "run-1",
      threadId: "thread-1",
      deliveryMode: "wake",
    });
    expect(result.details).toMatchObject({
      status: "accepted",
      deliveryMode: "wake",
      teamChatMessages: [{ message: "Status\n\nPlease review" }],
    });
  });

  it("retains the mailbox audit row when direct wake delivery fails", async () => {
    const send = vi.fn().mockRejectedValue(new Error("gateway unavailable"));
    const tool = createTeammateMessageTool("sender", "agent:sender:job-1", send);

    const result = await tool.execute("message-2", {
      jobId: "job-1",
      toAgentId: "worker",
      body: "Please retry",
    });

    expect(mocks.appendMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(result.content[0]?.text ?? "{}")).toMatchObject({
      error: "send_failed",
      messageId: "message-2",
      mailboxStored: true,
    });
  });

  it("rejects self-targets before mailbox or delivery work", async () => {
    const send = vi.fn();
    const tool = createTeammateMessageTool("sender", "agent:sender:job-1", send);

    const result = await tool.execute("message-self", {
      jobId: "job-1",
      toAgentId: "sender",
      body: "Loop back",
    });

    expect(JSON.parse(result.content[0]?.text ?? "{}")).toMatchObject({
      error: "self_target",
    });
    expect(mocks.getJob).not.toHaveBeenCalled();
    expect(mocks.resolveJobAgentSession).not.toHaveBeenCalled();
    expect(mocks.appendMessage).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("wakes broadcast recipients through canonical team-chat sends", async () => {
    const post = vi
      .fn()
      .mockImplementation(async ({ targetSessionKey }) => ({
        postId: `post:${targetSessionKey}`,
        threadId: `thread:${targetSessionKey}`,
        teamChatMessages: [{
          message: "Shared update",
          teamChat: { direction: "outgoing", toSessionKey: targetSessionKey },
        }],
      }));
    const tool = createTeammateBroadcastTool("sender", "agent:sender:job-1", post);

    const result = await tool.execute("broadcast-1", {
      jobId: "job-1",
      body: "Shared update",
    });

    expect(post).toHaveBeenCalledTimes(3);
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        targetSessionKey: "agent:worker:job-1",
        idempotencyKey: "legacy-teammate-broadcast:broadcast-1:worker",
      }),
    );
    expect(JSON.parse(result.content[0]?.text ?? "{}")).toMatchObject({
      recipients: 3,
      posted: 3,
      deliveryMode: "wake",
    });
    expect(JSON.parse(result.content[0]?.text ?? "{}")).not.toHaveProperty("teamChatMessages");
    expect(result.details).toMatchObject({
      deliveryMode: "wake",
      teamChatMessages: [
        { message: "Shared update" },
        { message: "Shared update" },
        { message: "Shared update" },
      ],
    });
  });
});
