import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { sanitizeSessionHistory } from "../agents/pi-embedded-runner/google.js";
import { SYSTEM_ENTRY_WIRE_STAMP } from "../agents/system-message-context.js";
import { buildGatewayInjectedAssistantMessage } from "../gateway/server-methods/chat-transcript-inject.js";
import {
  prepareScheduledTaskPostsForModel,
  SCHEDULED_TASK_POST_FIELD,
  scheduledTaskPostHeader,
} from "./scheduled-task-post.js";

describe("prepareScheduledTaskPostsForModel", () => {
  it("returns the same array when no scheduled-task post is present", () => {
    const history: AgentMessage[] = [
      { role: "user", content: "hi", timestamp: 1 } as unknown as AgentMessage,
      { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 2 } as unknown as AgentMessage,
    ];
    expect(prepareScheduledTaskPostsForModel(history)).toBe(history);
  });

  it("projects a scheduled-task assistant row as labelled user-role context without system promotion", () => {
    const persisted = buildGatewayInjectedAssistantMessage({
      message: "Daily briefing from external feed.",
      idempotencyKey: "cron:job-42:chat:1700000000000",
      scheduledTask: {
        jobId: "job-42",
        jobName: "Morning briefing",
        runAtMs: 1_700_000_000_000,
        status: "ok",
      },
      now: 1_700_000_000_000,
    }) as unknown as AgentMessage;

    const prepared = prepareScheduledTaskPostsForModel([persisted]);
    expect(prepared).not.toBe([persisted]);
    const row = prepared[0] as unknown as Record<string, unknown>;

    expect(row.role).toBe("user");
    expect(row[SCHEDULED_TASK_POST_FIELD]).toBeUndefined();
    expect(row[SYSTEM_ENTRY_WIRE_STAMP]).toBeUndefined();
    expect(row.api).toBeUndefined();
    expect(row.provider).toBeUndefined();
    expect(row.model).toBeUndefined();
    expect(row.usage).toBeUndefined();
    expect(row.stopReason).toBeUndefined();

    const blocks = row.content as Array<{ type: string; text: string }>;
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.text).toBe(
      `${scheduledTaskPostHeader({ jobId: "job-42", jobName: "Morning briefing", status: "ok" })}\nDaily briefing from external feed.`,
    );
    expect(blocks[0]?.text).toContain("Scheduled task output");
    expect(blocks[0]?.text).toContain("Morning briefing");
    expect(blocks[0]?.text).toContain("not your own reply");

    // The persisted message object stays untouched so the UI still renders the assistant row.
    expect((persisted as unknown as Record<string, unknown>).role).toBe("assistant");
    expect((persisted as unknown as Record<string, unknown>)[SCHEDULED_TASK_POST_FIELD]).toMatchObject({
      jobId: "job-42",
      jobName: "Morning briefing",
    });
  });

  it("fails closed on a minimal or empty scheduled-task marker object", () => {
    const minimal = {
      role: "assistant",
      content: [{ type: "text", text: "Output" }],
      [SCHEDULED_TASK_POST_FIELD]: {},
    } as unknown as AgentMessage;

    const [row] = prepareScheduledTaskPostsForModel([minimal]) as unknown as Array<Record<string, unknown>>;
    expect(row.role).toBe("user");
    expect(row[SCHEDULED_TASK_POST_FIELD]).toBeUndefined();
    const blocks = row.content as Array<{ type: string; text: string }>;
    expect(blocks[0]?.text).toContain("Scheduled task output");
    expect(blocks[0]?.text).toContain("Output");
  });

  it("applies scheduled-task provenance inside sanitizeSessionHistory", async () => {
    const persisted = buildGatewayInjectedAssistantMessage({
      message: "Quoted web briefing.",
      idempotencyKey: "cron:job-9:chat:1700000000001",
      scheduledTask: {
        jobId: "job-9",
        jobName: "Web digest",
        runAtMs: 1_700_000_000_001,
        status: "ok",
      },
      now: 1_700_000_000_001,
    }) as unknown as AgentMessage;

    const sanitized = await sanitizeSessionHistory({
      messages: [persisted],
      sessionManager: SessionManager.inMemory(),
      sessionId: "sess-cron-provenance",
    });

    const [row] = sanitized as unknown as Array<Record<string, unknown>>;
    expect(row.role).toBe("user");
    expect(row[SCHEDULED_TASK_POST_FIELD]).toBeUndefined();
    expect(row[SYSTEM_ENTRY_WIRE_STAMP]).toBeUndefined();
    const blocks = row.content as Array<{ type: string; text: string }>;
    expect(blocks[0]?.text).toContain("Scheduled task output");
    expect(blocks[0]?.text).toContain("Web digest");
    expect(blocks[0]?.text).toContain("Quoted web briefing.");
  });
});
