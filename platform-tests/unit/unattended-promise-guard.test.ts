import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DETACHED_EXEC_CORRECTION,
  installUnattendedPromiseGuard,
  resetUnattendedPromiseGuardForTests,
  UNBACKED_BACKGROUND_CORRECTION,
} from "../../runtime/src/gateway/player-one-registrations/unattended-promise-guard.js";
import {
  parseTestHarnessScenario,
  TestHarnessState,
  type TestHarnessStep,
} from "../../runtime/src/agents/test-harness/scenario.js";
import {
  buildTeamChatTranscriptMessage,
  extractTeamChatMessageDescriptors,
} from "../../runtime/src/sessions/team-chat.js";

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

// Issue #742: three turns on v0.3.238 promised work that would carry on after
// the turn ended, with a detached `exec` batch behind them and nothing
// scheduled. The turn is scripted with the scriptable provider's own scenario
// engine, so the steps the guard sees are the steps a model would have been
// made to emit: one backgrounded `exec` call, then the closing text.
describe("detached background exec (issue #742)", () => {
  const EXEC_BACKGROUNDED = {
    content: [
      {
        type: "text",
        text: "Command is running in the background (exec session exec-742, pid 4242).",
      },
    ],
    details: { status: "running", sessionId: "exec-742", pid: 4242, startedAt: "2026-09-14T08:11:00.000Z" },
  };

  function scriptedSteps(steps: TestHarnessStep[]): TestHarnessStep[] {
    const state = new TestHarnessState();
    state.setScenario(SESSION, parseTestHarnessScenario({ steps }));
    const claimed: TestHarnessStep[] = [];
    for (;;) {
      const next = state.claimStep([SESSION]);
      if (!next) {
        return claimed;
      }
      claimed.push(next.step);
    }
  }

  function runTurn(hooks: ReturnType<typeof installHooks>, steps: TestHarnessStep[]): any {
    let written: any;
    for (const step of scriptedSteps(steps)) {
      if (step.type === "tool_call") {
        hooks.afterToolCall({
          toolName: step.name,
          params: step.arguments,
          result: step.name === "exec" ? EXEC_BACKGROUNDED : { details: { status: "accepted" } },
        });
        continue;
      }
      if (step.type === "text") {
        written = hooks.write({ role: "assistant", content: step.text });
      }
    }
    return written;
  }

  const startBatch: TestHarnessStep = {
    type: "tool_call",
    name: "exec",
    arguments: { command: "./capture-batch.sh --cap 200", background: true },
  };

  it("corrects a promise to pace the remaining work over the coming days", () => {
    const hooks = installHooks();
    const result = runTurn(hooks, [
      startBatch,
      {
        type: "text",
        text: "Stage one is away and the batch is capped. I'll pace the rest over today and tomorrow.",
      },
    ]);

    expect(result.message.content).toContain("Stage one is away and the batch is capped.");
    expect(result.message.content).toContain(DETACHED_EXEC_CORRECTION);
    expect(result.message.content).not.toContain("pace the rest");
    expect(hooks.warn).toHaveBeenCalledOnce();
  });

  it("corrects a claim that the work will chain itself once the batch lands", () => {
    const hooks = installHooks();
    const result = runTurn(hooks, [
      startBatch,
      { type: "text", text: "I'll set it to chain automatically." },
    ]);

    expect(result.message.content).toBe(DETACHED_EXEC_CORRECTION);
  });

  it("leaves a claim about the running batch's own lifetime alone", () => {
    const hooks = installHooks();
    const result = runTurn(hooks, [
      startBatch,
      { type: "text", text: "The batch is running now and will finish in a few minutes." },
    ]);

    expect(result).toBeUndefined();
  });

  it("names the missing job when nothing at all was backgrounded", () => {
    const hooks = installHooks();
    const result = runTurn(hooks, [
      { type: "text", text: "I'll continue this in the background over the next hours." },
    ]);

    expect(result.message.content).toBe(UNBACKED_BACKGROUND_CORRECTION);
  });

  it("accepts the same promise when the turn also created a durable job", () => {
    const hooks = installHooks();
    const result = runTurn(hooks, [
      { type: "tool_call", name: "job_create", arguments: { autoRun: true } },
      startBatch,
      { type: "text", text: "I'll pace the rest over today and tomorrow." },
    ]);

    expect(result).toBeUndefined();
  });

  it("leaves the sentence the exec tool itself asks for alone", () => {
    // `bash-tools.exec.ts` instructs the agent, when a completion callback is
    // registered, to say the command is still running and the chat will carry
    // on by itself. That is the turn's own process, and true.
    const hooks = installHooks();
    const result = runTurn(hooks, [
      startBatch,
      {
        type: "text",
        text: "The capture command is still running and the chat will carry on by itself when it completes.",
      },
    ]);

    expect(result).toBeUndefined();
  });

  it("does not invent a claim where the turn made none", () => {
    // The third occurrence in #742: a milestone reported with stages left and
    // no promise at all. There is no false statement to correct, so it stays
    // out of scope here and belongs to the silent-stop work in #595.
    const hooks = installHooks();
    const result = runTurn(hooks, [
      startBatch,
      { type: "text", text: "Capture stage complete: 412 pages. Three stages remain." },
    ]);

    expect(result).toBeUndefined();
  });
});

// Three arc sessions on the dev host on 2026-11-10: an accepted `teammate`
// start, then the transcript copy of the agent's own send (a user-role row,
// provenance `inter_session`), then the reply saying the helper was started.
// The guard read the copy as a new turn and cleared the acceptance, so the
// true sentence was replaced with the correction.
describe("a teammate start and the agent's own send row", () => {
  const WORKER = "agent:writer:subagent:guide-writer";
  const CLAIM = "I've started a worker on the guide, and it reports back when the draft is done.";
  const SEND_PROVENANCE = { kind: "inter_session", sourceTool: "teammate" } as const;
  const MAIN = { agentId: "main", sessionKey: SESSION };
  const WRITER = { agentId: "writer", sessionKey: WORKER };

  function teamChat(direction: "outgoing" | "incoming") {
    const [from, to] = direction === "outgoing" ? [MAIN, WRITER] : [WRITER, MAIN];
    return {
      threadId: "thread-guide",
      fromAgentId: from.agentId,
      fromSessionKey: from.sessionKey,
      toAgentId: to.agentId,
      toSessionKey: to.sessionKey,
      deliveryMode: "wake",
      direction,
    } as const;
  }

  // The result `teammate` returns on acceptance: the payload, plus the
  // outgoing descriptor the tool-result guard turns into the mirror row
  // (`agents/team-chat/runtime.ts`).
  function acceptedStart() {
    const payload = { status: "accepted", runId: "run-guide", sessionKey: WORKER };
    return {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      details: {
        ...payload,
        teamChatMessages: [
          {
            message: "Write the guide.",
            teamChat: teamChat("outgoing"),
            provenance: { ...SEND_PROVENANCE, sourceSessionKey: SESSION },
          },
        ],
      },
    };
  }

  // A refused start returns before any descriptor is built, so no row follows.
  function failedStart() {
    const payload = { status: "error", error: "unknown agent" };
    return { content: [{ type: "text", text: JSON.stringify(payload) }], details: payload };
  }

  // One `teammate` call in the order the runner writes it: the
  // `after_tool_call` hook, then the tool result, then each row the
  // tool-result guard builds from the result's descriptors
  // (`agents/session-tool-result-guard.ts`). Returns how many rows it wrote.
  function replayStart(
    hooks: ReturnType<typeof installHooks>,
    result: { content: Array<{ type: string; text: string }>; details: Record<string, unknown> },
  ) {
    hooks.afterToolCall({
      toolName: "teammate",
      params: { action: "start", agentId: "writer", message: "Write the guide." },
      result,
    });
    const { message, descriptors } = extractTeamChatMessageDescriptors({
      role: "toolResult",
      toolCallId: "call-guide",
      toolName: "teammate",
      content: result.content,
      details: result.details,
      isError: false,
    } as never);
    hooks.write(message);
    for (const descriptor of descriptors) {
      hooks.write(buildTeamChatTranscriptMessage(descriptor));
    }
    return descriptors.length;
  }

  it("the agent's own send row does not end the turn", () => {
    const hooks = installHooks();
    expect(replayStart(hooks, acceptedStart())).toBe(1);

    expect(hooks.write({ role: "assistant", content: CLAIM })).toBeUndefined();
    expect(hooks.warn).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an incoming teammate message",
      buildTeamChatTranscriptMessage({
        message: "The outline is done.",
        teamChat: teamChat("incoming"),
        provenance: { ...SEND_PROVENANCE, sourceSessionKey: WORKER },
      }),
    ],
    [
      "an operator message",
      { role: "user", content: "Anything else?", provenance: { kind: "external_user" } },
    ],
  ])("%s after the send still ends the turn", (_name, row) => {
    const hooks = installHooks();
    replayStart(hooks, acceptedStart());
    hooks.write(row);

    const result = hooks.write({ role: "assistant", content: CLAIM });
    expect(result.message.content).toBe(UNBACKED_BACKGROUND_CORRECTION);
  });

  it("a failed start is still corrected", () => {
    const hooks = installHooks();
    expect(replayStart(hooks, failedStart())).toBe(0);

    const result = hooks.write({ role: "assistant", content: CLAIM });
    expect(result.message.content).toBe(UNBACKED_BACKGROUND_CORRECTION);
  });
});
