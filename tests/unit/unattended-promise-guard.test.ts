import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  installUnattendedPromiseGuard,
  resetUnattendedPromiseGuardForTests,
  UNBACKED_BACKGROUND_CORRECTION,
} from "../../easyclaw/src/gateway/easy-registrations/unattended-promise-guard.js";

type Handler = (event: any, ctx: any) => any;

const SESSION = "agent:main:aa:unattended-guard-test";

function installHooks() {
  const handlers = new Map<string, Handler[]>();
  const warn = vi.fn();
  installUnattendedPromiseGuard({
    logger: { info: vi.fn(), warn },
    on: (event: string, handler: Handler) => {
      const registered = handlers.get(event) ?? [];
      registered.push(handler);
      handlers.set(event, registered);
    },
  } as any);

  return {
    warn,
    afterToolCall: (event: any) =>
      handlers.get("after_tool_call")?.[0]?.(event, { sessionKey: SESSION, agentId: "main" }),
    write: (message: any) =>
      handlers.get("before_message_write")?.[0]?.(
        { message },
        { sessionKey: SESSION, agentId: "main" },
      ),
  };
}

beforeEach(() => {
  resetUnattendedPromiseGuardForTests();
});

describe("unattended promise guard", () => {
  it("replaces an unbacked unattended-work promise with a truthful boundary", () => {
    const hooks = installHooks();
    const result = hooks.write({
      role: "assistant",
      content: "The initial setup is complete. I'll keep working on this in the background while you're away.",
    });

    expect(result.message.content).toContain("The initial setup is complete.");
    expect(result.message.content).toContain(UNBACKED_BACKGROUND_CORRECTION);
    expect(result.message.content).not.toContain("I'll keep working");
    expect(hooks.warn).toHaveBeenCalledOnce();
  });

  it("also catches an unsupported claim that a background mechanism was started", () => {
    const hooks = installHooks();
    const result = hooks.write({
      role: "assistant",
      content: [{ type: "text", text: "I've launched a background worker, so you can walk away now." }],
    });

    expect(result.message.content[0].text).toBe(UNBACKED_BACKGROUND_CORRECTION);
  });

  it("leaves honest limitations and ordinary future work untouched", () => {
    const hooks = installHooks();
    const messages = [
      "I cannot continue in the background until a background task is started.",
      "I'll continue with the next step in this response.",
      "Earlier I said, ‘I'll keep working in the background’, but that was wrong.",
    ];

    for (const content of messages) {
      expect(hooks.write({ role: "assistant", content })).toBeUndefined();
    }
  });

  it("accepts a promise after a background agent turn is durably accepted", () => {
    const hooks = installHooks();
    hooks.afterToolCall({
      toolName: "teammate",
      params: {
        action: "start",
        agentId: "coordinator",
        sessionKey: "agent:coordinator:subagent:job-example-run-example",
      },
      result: { details: { status: "accepted" } },
    });

    expect(
      hooks.write({
        role: "assistant",
        content: "I'll keep working on this in the background while you're away.",
      }),
    ).toBeUndefined();
  });

  it("accepts a promise after atomic job creation starts its coordinator", () => {
    const hooks = installHooks();
    hooks.afterToolCall({
      toolName: "job_create",
      params: { autoRun: true },
      result: { details: { status: "accepted", coordinatorRunId: "coordinator-run" } },
    });

    expect(
      hooks.write({
        role: "assistant",
        content: "I've started a background job and will keep working while you're away.",
      }),
    ).toBeUndefined();
  });

  it("does not treat job creation without coordinator launch as background execution", () => {
    const hooks = installHooks();
    hooks.afterToolCall({
      toolName: "job_create",
      params: { autoRun: true },
      result: { details: { status: "active", runId: "run-example" } },
    });

    const result = hooks.write({
      role: "assistant",
      content: "I've started a background job and will keep working while you're away.",
    });
    expect(result.message.content).toBe(UNBACKED_BACKGROUND_CORRECTION);
  });

  it("does not accept a failed teammate launch", () => {
    const hooks = installHooks();
    hooks.afterToolCall({
      toolName: "teammate",
      params: { action: "start", agentId: "coordinator" },
      result: {
        content: [{ type: "text", text: JSON.stringify({ status: "error", error: "unavailable" }) }],
      },
    });

    const result = hooks.write({
      role: "assistant",
      content: "I'll continue unattended in the background.",
    });
    expect(result.message.content).toContain(UNBACKED_BACKGROUND_CORRECTION);
  });

  it("clears prior launch evidence when a new user turn starts", () => {
    const hooks = installHooks();
    hooks.afterToolCall({
      toolName: "teammate",
      params: { action: "send", sessionKey: "agent:coordinator:subagent:job-example-run-example" },
      result: { status: "accepted" },
    });
    hooks.write({ role: "user", content: "Do something else." });

    const result = hooks.write({
      role: "assistant",
      content: "I'll keep working on the new request in the background.",
    });
    expect(result.message.content).toBe(UNBACKED_BACKGROUND_CORRECTION);
  });
});
