import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import {
  closeTeamChatThreadStore,
  openTeamChatThread,
  recordTeamChatRun,
  setTeamChatDbPathForTests,
} from "../team-chat/thread-store.js";
import { createSessionsSendTool } from "./sessions-send-tool.js";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-send-alias-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("sessions_send compatibility alias", () => {
  it("routes through the unified team-chat runtime", async () => {
    const thread = openTeamChatThread({
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      createdBy: "agent:main:main",
      turnBudget: 7,
    }).thread;
    recordTeamChatRun(thread.threadId, "first-contact-complete");

    const gateway = vi.fn(async (request: { method: string }) => {
      if (request.method === "agent") return { runId: "run-2" };
      if (request.method === "agent.wait") return { status: "ok" };
      if (request.method === "chat.history") {
        return {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Alias answer" }],
              teamChat: {
                threadId: thread.threadId,
                fromAgentId: "researcher",
                fromSessionKey: thread.targetSessionKey,
                toAgentId: "main",
                deliveryMode: "wake",
                direction: "outgoing",
                runId: "run-2",
              },
            },
          ],
        };
      }
      throw new Error(`unexpected method ${request.method}`);
    });
    const tool = createSessionsSendTool({
      agentSessionKey: "agent:main:main",
      config: { tools: { sessions: { visibility: "all" } } } as OpenClawConfig,
      callGateway: gateway as never,
    });

    const result = await tool.execute("call-1", {
      agentId: "researcher",
      message: "Use the unified path",
      timeoutSeconds: 5,
    });

    expect(result.details).toMatchObject({
      status: "ok",
      reply: "Alias answer",
      teamChatReplyPersisted: true,
      thread: { threadId: thread.threadId },
      teamChatMessages: [
        { message: "Use the unified path", teamChat: { direction: "outgoing" } },
        { message: "Alias answer", teamChat: { direction: "incoming" } },
      ],
    });
    expect(gateway.mock.calls.find(([request]) => request.method === "agent")?.[0]).toMatchObject({
      params: {
        sessionKey: thread.targetSessionKey,
        teamChat: { record: { threadId: thread.threadId, direction: "incoming" } },
      },
    });
  });
});
