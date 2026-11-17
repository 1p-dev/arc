import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DETACHED_EXEC_CORRECTION,
  installUnattendedPromiseGuard,
  resetUnattendedPromiseGuardForTests,
  UNBACKED_BACKGROUND_CORRECTION,
  type UnattendedPromiseGuardDeps,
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

function installHooks(deps?: UnattendedPromiseGuardDeps) {
  const handlers = new Map<string, Handler[]>();
  const warn = vi.fn();
  installUnattendedPromiseGuard(
    {
      logger: { info: vi.fn(), warn },
      on: (event: string, handler: Handler) => {
        const registered = handlers.get(event) ?? [];
        registered.push(handler);
        handlers.set(event, registered);
      },
    } as any,
    deps,
  );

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

  // A coding agent holds `teammate_send` in place of `teammate`: its accepted
  // send is the same mechanism, and a refused one is none.
  it("accepts a promise after an accepted teammate_send, and not after a refused one", () => {
    const hooks = installHooks();
    const promise = { role: "assistant", content: "I'll keep working on this in the background while you're away." };
    hooks.afterToolCall({
      toolName: "teammate_send",
      params: { sessionKey: "agent:coordinator:subagent:job-example-run-example", message: "Carry on." },
      result: { details: { status: "error", error: "unavailable" } },
    });
    expect(hooks.write(promise).message.content).toContain(UNBACKED_BACKGROUND_CORRECTION);

    hooks.write({ role: "user", content: "Try again." });
    hooks.afterToolCall({
      toolName: "teammate_send",
      params: { sessionKey: "agent:coordinator:subagent:job-example-run-example", message: "Carry on." },
      result: { details: { status: "accepted" } },
    });
    expect(hooks.write(promise)).toBeUndefined();
  });

  // Live, dev host, 2026-11-17: a main chat set a three-minute timer and said
  // it would look again; the guard put "I have not started a background task
  // or worker" in its mouth, and the timer then woke it to deliver the report.
  describe("a timer the chat set", () => {
    const promise = {
      role: "assistant",
      content: "They haven't run yet. I'll keep checking on them in the background while you're away.",
    };
    const corrected = (hooks: ReturnType<typeof installHooks>) =>
      expect(hooks.write(promise)?.message.content).toContain(UNBACKED_BACKGROUND_CORRECTION);
    const setTimer = (timerId: string, repeatCount = 1) => ({
      toolName: "timer",
      params: { action: "set", delay_seconds: 180, repeat_count: repeatCount },
      result: toolResult({
        status: "scheduled",
        timerId,
        recipient: "this chat",
        firstCallbackAt: new Date(Date.now() + 180_000).toISOString(),
        repeatCount,
        ...(repeatCount > 1 ? { intervalSeconds: 180 } : {}),
        survivesRestart: true,
      }),
    });
    const callback = (timerId: string, occurrence: number, repeatCount: number) => ({
      role: "user",
      content: "[system] Timer callback: check the two sessions.",
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "timer-callback",
        severity: "info",
        forwardToModel: true,
        data: { source: "timer", timerId, occurrence, repeatCount },
      },
    });

    it("backs a promise to look again while it has a callback to come, across the operator's turns", () => {
      const hooks = installHooks();
      corrected(hooks);
      hooks.afterToolCall(setTimer("timer-1"));
      expect(hooks.write(promise)).toBeUndefined();
      hooks.write({ role: "user", content: "And now?" });
      expect(hooks.write(promise)).toBeUndefined();
    });

    it("stops backing it once its last callback has come, or it is cancelled", () => {
      const hooks = installHooks();
      hooks.afterToolCall(setTimer("timer-1"));
      hooks.write(callback("another-timer", 1, 1));
      expect(hooks.write(promise)).toBeUndefined();
      hooks.write(callback("timer-1", 1, 1));
      corrected(hooks);

      hooks.afterToolCall(setTimer("timer-2", 2));
      hooks.write(callback("timer-2", 1, 2));
      expect(hooks.write(promise)).toBeUndefined();
      hooks.write(callback("timer-2", 2, 2));
      corrected(hooks);

      hooks.afterToolCall(setTimer("timer-3"));
      hooks.afterToolCall({
        toolName: "timer",
        params: { action: "cancel", timer_id: "timer-3" },
        result: toolResult({ status: "canceled", isError: false, timerId: "timer-3" }),
      });
      corrected(hooks);
    });

    it("is not set by a list, a refusal or another tool's scheduled result", () => {
      const hooks = installHooks();
      for (const call of [
        { toolName: "timer", params: { action: "set" }, error: "timer requires an originating chat" },
        { toolName: "timer", params: { action: "set" }, result: toolResult({ status: "error", error: "unavailable" }) },
        { toolName: "timer", params: { action: "list" }, result: toolResult({ status: "ok", timers: [] }) },
        { toolName: "oc_cron", params: { action: "add" }, result: toolResult({ status: "scheduled", timerId: "x" }) },
      ]) {
        hooks.afterToolCall(call);
        corrected(hooks);
      }
    });

    it("does not back a start this turn asked for and was refused", () => {
      const hooks = installHooks();
      hooks.afterToolCall({
        toolName: "teammate",
        params: { action: "start", agentId: "coordinator" },
        result: toolResult({ status: "error", error: "unavailable" }),
      });
      hooks.afterToolCall(setTimer("timer-1"));
      expect(
        hooks.write({ role: "assistant", content: "I've launched a background worker, so you can walk away now." })
          .message.content,
      ).toBe(UNBACKED_BACKGROUND_CORRECTION);
      expect(hooks.write(promise)).toBeUndefined();
    });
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

type ToolResult = { content: Array<{ type: string; text: string }>; details: Record<string, unknown> };
type ToolCall = { name: string; params: Record<string, unknown>; result: ToolResult };
type Hooks = ReturnType<typeof installHooks>;

const SEND_PROVENANCE = { kind: "inter_session", sourceTool: "teammate" } as const;

/** A tool result as the tools return it: the payload as JSON text, and as `details`. */
function toolResult(details: Record<string, unknown>, text = JSON.stringify(details)): ToolResult {
  return { content: [{ type: "text", text }], details };
}

function teamChatBetween(
  from: { agentId: string; sessionKey: string },
  to: { agentId: string; sessionKey: string },
  direction: "outgoing" | "incoming",
) {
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

/**
 * The session tree as the runtime holds it: who has a session below. The
 * gateway reads it from the chat catalogue (`hasSessionBelow` in
 * `sessions/session-subtree.ts`, passed in by `install.ts`); here an accepted
 * start puts the new session below its starter, as the runtime does before
 * the start returns.
 */
function sessionTree() {
  const starters = new Set<string>();
  return {
    started: (starterKey: string) => starters.add(starterKey),
    hasSessionBelow: vi.fn((sessionKey: string) => starters.has(sessionKey)),
  };
}

/**
 * One tool call in the order the runner writes it: the `after_tool_call`
 * hook, then the tool result, then each row the tool-result guard builds from
 * the result's team-chat descriptors (`agents/session-tool-result-guard.ts`).
 * Returns how many such rows it wrote.
 */
function replayToolCall(hooks: Hooks, call: ToolCall, tree?: ReturnType<typeof sessionTree>): number {
  if (call.result.details.status === "accepted" && typeof call.result.details.sessionKey === "string") {
    tree?.started(SESSION);
  }
  hooks.afterToolCall({ toolName: call.name, params: call.params, result: call.result });
  const { message, descriptors } = extractTeamChatMessageDescriptors({
    role: "toolResult",
    toolCallId: `call-${call.name}`,
    toolName: call.name,
    content: call.result.content,
    details: call.result.details,
    isError: false,
  } as never);
  hooks.write(message);
  for (const descriptor of descriptors) {
    hooks.write(buildTeamChatTranscriptMessage(descriptor));
  }
  return descriptors.length;
}

// Three arc sessions on the dev host on 2026-11-10: an accepted `teammate`
// start, then the transcript copy of the agent's own send (a user-role row,
// provenance `inter_session`), then the reply saying the helper was started.
// The guard read the copy as a new turn and cleared the acceptance, so the
// true sentence was replaced with the correction.
describe("a teammate start and the agent's own send row", () => {
  const WORKER = "agent:writer:subagent:guide-writer";
  const CLAIM = "I've started a worker on the guide, and it reports back when the draft is done.";
  const PROMISE = "I'll keep working on the guide in the background while you're away.";
  const MAIN = { agentId: "main", sessionKey: SESSION };
  const WRITER = { agentId: "writer", sessionKey: WORKER };

  // The result `teammate` returns on acceptance: the payload, plus the
  // outgoing descriptor the tool-result guard turns into the mirror row
  // (`agents/team-chat/runtime.ts`).
  function acceptedStart(): ToolCall {
    const payload = { status: "accepted", runId: "run-guide", sessionKey: WORKER };
    return {
      name: "teammate",
      params: { action: "start", agentId: "writer", message: "Write the guide." },
      result: toolResult(
        {
          ...payload,
          teamChatMessages: [
            {
              message: "Write the guide.",
              teamChat: teamChatBetween(MAIN, WRITER, "outgoing"),
              provenance: { ...SEND_PROVENANCE, sourceSessionKey: SESSION },
            },
          ],
        },
        JSON.stringify(payload),
      ),
    };
  }

  // A refused start returns before any descriptor is built, so no row follows.
  function failedStart(): ToolCall {
    return {
      name: "teammate",
      params: { action: "start", agentId: "writer", message: "Write the guide." },
      result: toolResult({ status: "error", error: "unknown agent" }),
    };
  }

  const NEXT_TURNS = [
    [
      "an incoming teammate message",
      buildTeamChatTranscriptMessage({
        message: "The outline is done.",
        teamChat: teamChatBetween(WRITER, MAIN, "incoming"),
        provenance: { ...SEND_PROVENANCE, sourceSessionKey: WORKER },
      }),
    ],
    ["an operator message", { role: "user", content: "Anything else?", provenance: { kind: "external_user" } }],
  ] as const;

  it("the agent's own send row does not end the turn", () => {
    const hooks = installHooks();
    expect(replayToolCall(hooks, acceptedStart())).toBe(1);

    expect(hooks.write({ role: "assistant", content: CLAIM })).toBeUndefined();
    expect(hooks.write({ role: "assistant", content: PROMISE })).toBeUndefined();
    expect(hooks.warn).not.toHaveBeenCalled();
  });

  it.each(NEXT_TURNS)("%s after the send still ends the turn: a promise needs a start of its own", (_name, row) => {
    const tree = sessionTree();
    const hooks = installHooks(tree);
    replayToolCall(hooks, acceptedStart(), tree);
    hooks.write(row);

    const result = hooks.write({ role: "assistant", content: PROMISE });
    expect(result.message.content).toBe(UNBACKED_BACKGROUND_CORRECTION);
  });

  // This is the sentence the guard used to strike in the turn after a start:
  // it only says the worker was started, and it was.
  it.each(NEXT_TURNS)("%s after the send does not make the report of that start false", (_name, row) => {
    const tree = sessionTree();
    const hooks = installHooks(tree);
    replayToolCall(hooks, acceptedStart(), tree);
    hooks.write(row);

    expect(hooks.write({ role: "assistant", content: CLAIM })).toBeUndefined();
    expect(hooks.warn).not.toHaveBeenCalled();
  });

  it("a failed start is still corrected", () => {
    const tree = sessionTree();
    const hooks = installHooks(tree);
    expect(replayToolCall(hooks, failedStart(), tree)).toBe(0);

    const result = hooks.write({ role: "assistant", content: CLAIM });
    expect(result.message.content).toBe(UNBACKED_BACKGROUND_CORRECTION);
  });

  it("a failed start is corrected in a session that started someone in an earlier turn too", () => {
    const tree = sessionTree();
    const hooks = installHooks(tree);
    replayToolCall(hooks, acceptedStart(), tree);
    hooks.write({ role: "user", content: "Start a second writer.", provenance: { kind: "external_user" } });
    replayToolCall(hooks, failedStart(), tree);

    const result = hooks.write({ role: "assistant", content: "I've started a second worker on the guide." });
    expect(result.message.content).toBe(UNBACKED_BACKGROUND_CORRECTION);
  });
});

// The dev host, 2026-11-11 00:12:01Z, arc test chat `arc-smoke-4`: the main
// chat's report on a finished list had "I have not started a background task
// or worker, so this work will stop after this response. …" written into it.
// Nothing was running, the report promised nothing, and the main chat had
// started its manager a turn earlier (accepted, the manager's session on
// record below it).
//
// Both turns are replayed as the transcript holds them: the rows in their
// order, each tool call with the status its result carried, and the two
// replies. The texts are the transcript's, less its ids and link. One
// sentence is a reconstruction, because the guard replaces a sentence before
// it is written and nothing keeps the original: the first sentence of the
// report's second bullet. Its place is known exactly (the correction took the
// bullet's marker and label with it), and so is what it has to be for the
// guard to fire in a turn with no promise in it: a first-person "started",
// "created" or "set up" with "task", "worker", "job", "process" or "run".
describe("a main chat reports a finished worker's result (dev host, 2026-11-11)", () => {
  const MANAGER_KEY = "agent:general:subagent:a2a-manager";
  const MAIN = { agentId: "main", sessionKey: SESSION };
  const MANAGER = { agentId: "general", sessionKey: MANAGER_KEY };
  const BRIEF = "You are arc-smoke-4-manager. Hand the list to one general worker, check it, and report to me.";

  const systemEntry = (type: string) => ({
    role: "user",
    content: `[system] ${type}`,
    provenance: { kind: "internal_system" },
    playerOneSystem: { type },
  });
  const assistant = (text: string | undefined, ...calls: ToolCall[]) => ({
    role: "assistant",
    content: [
      ...(text ? [{ type: "text", text }] : []),
      ...calls.map((call) => ({ type: "toolCall", id: `call-${call.name}`, name: call.name, arguments: call.params })),
    ],
  });

  const START_MANAGER: ToolCall = {
    name: "teammate",
    params: { action: "start", agentId: "general", label: "arc-smoke-4-manager", role: "manager", message: BRIEF },
    result: toolResult(
      {
        status: "accepted",
        replyId: "reply-start",
        sessionKey: MANAGER_KEY,
        arcTeam: "team-a950",
        role: "manager",
        teamChatMessages: [
          {
            message: BRIEF,
            teamChat: teamChatBetween(MAIN, MANAGER, "outgoing"),
            provenance: { ...SEND_PROVENANCE, sourceSessionKey: SESSION },
          },
        ],
      },
      JSON.stringify({ status: "accepted", replyId: "reply-start", sessionKey: MANAGER_KEY }),
    ),
  };
  const exec = (command: string): ToolCall => ({
    name: "exec",
    params: { command },
    result: toolResult({ status: "completed", exitCode: 0, durationMs: 40 }, "[workspace: Test Workspace]\n7876d1b done"),
  });
  const journal = (status: string): ToolCall => ({
    name: "journal",
    params: { action: "write", status, taskId: "T-c291" },
    result: toolResult({ written: true, id: 254, who: "arc-smoke-4-main" }),
  });
  const statusLine = (message: string): ToolCall => ({
    name: "oc_subagents",
    params: { action: "status", message },
    result: toolResult({ status: "ok", action: "status", sessionKey: SESSION, statusLine: message }),
  });
  const fileTool = (name: "write" | "edit"): ToolCall => ({
    name,
    params: { file_path: "/workspaces/projects/test/arc-smoke-4/work/main/note.md" },
    result: toolResult({ firstChangedLine: 1 }, "Successfully wrote the note."),
  });

  /** The turn the operator opened: "Yes, go ahead." The main chat starts its manager and says so. */
  function replayStartTurn(hooks: Hooks, tree: ReturnType<typeof sessionTree>) {
    hooks.write({ role: "user", content: "Yes, go ahead.", provenance: { kind: "external_user" } });
    hooks.write(systemEntry("agent-turn-context"));
    for (const batch of [
      [exec("cd arc-smoke-4 && git commit -qm staffing")],
      [START_MANAGER],
      [
        {
          name: "timer",
          params: { action: "set", delay_seconds: 1800 },
          result: toolResult({ status: "scheduled", timerId: "timer-1", survivesRestart: true }),
        },
        journal("waiting"),
        statusLine("arc-smoke-4: waiting on manager's report for T-c291"),
        fileTool("write"),
      ],
    ]) {
      hooks.write(assistant(undefined, ...batch));
      for (const call of batch) {
        replayToolCall(hooks, call, tree);
      }
    }
    return hooks.write(
      assistant(
        "The manager is running on the General agent, under the name `arc-smoke-4-manager`. I gave it 30 minutes to report back, with a timer set for 01:40, and I'll bring you the finished list when it comes in.",
      ),
    );
  }

  /** The turn the manager's report opened, 44 seconds later: seven tool calls, none of them a start. */
  function replayReportTurn(hooks: Hooks, tree: ReturnType<typeof sessionTree>, extra: ToolCall[] = []) {
    hooks.write(
      buildTeamChatTranscriptMessage({
        message: "T-c291 done: arc-smoke-4/work/deliverable/packing-list.md (195 words). Accepted on the first pass.",
        teamChat: teamChatBetween(MANAGER, MAIN, "incoming"),
        provenance: { ...SEND_PROVENANCE, sourceSessionKey: MANAGER_KEY },
      }),
    );
    hooks.write(systemEntry("team-chat-guidance"));
    hooks.write(systemEntry("pinned-files"));
    const batches: Array<[string | undefined, ToolCall[]]> = [
      [
        "[*] The manager says the list is done. I'm closing out the record: cancelling the deadline timer, moving T-c291 to done/ and committing.",
        [
          {
            name: "timer",
            params: { action: "cancel", timer_id: "timer-1" },
            result: toolResult({ status: "canceled", isError: false, timerId: "timer-1" }),
          },
          exec("cd arc-smoke-4/git && git mv tasks/active/T-c291.md tasks/done/ && git commit -qm done"),
          {
            name: "tools_load",
            params: { tools: ["workspace_list"] },
            result: toolResult({ status: "ok", loaded: ["workspace_list"] }),
          },
        ],
      ],
      [undefined, [{ name: "workspace_list", params: {}, result: toolResult({ count: 2 }, "[]") }]],
      [undefined, [journal("completed"), statusLine("arc-smoke-4: list done; nothing pending"), fileTool("edit")]],
      [undefined, extra],
    ];
    for (const [text, batch] of batches) {
      if (!text && batch.length === 0) {
        continue;
      }
      hooks.write(assistant(text, ...batch));
      for (const call of batch) {
        replayToolCall(hooks, call, tree);
      }
    }
  }

  const BEFORE = [
    "The packing list is done: [packing-list.md](workspace://test/arc-smoke-4/work/deliverable/packing-list.md).",
    "",
    '- **What the manager reports:** 195 words, with a top line, the four headings and a "please don\'t bring" note. The school and farm names are made up. The worker\'s first draft passed the manager\'s check.',
    "",
  ].join("\n");
  // Reconstructed: see the note above.
  const STRUCK = "- **How it was made:** I started one manager on the General agent, and it ran one worker.";
  const AFTER = [
    " As my directive says, I accepted the list on the manager's report and didn't re-read it myself.",
    "- **The record:** my task is marked done and the arc's git history now has five commits. Nothing is left waiting.",
    "",
    "The manager is still open but has nothing to do.",
  ].join("\n");
  // The reply closed by asking the operator, which the guard leaves alone
  // whatever it holds (test arc 7). The tests of how a report of a start is
  // checked use the report without its question.
  const QUESTION = " Want me to close its team properly, or leave it as it is for you to inspect?";
  const REPORT = `${BEFORE}${STRUCK}${AFTER}`;
  const REPLY = `${REPORT}${QUESTION}`;
  const report = (text = REPORT) => ({ role: "assistant", content: [{ type: "text", text }] });

  it("leaves the report as the main chat wrote it", () => {
    const tree = sessionTree();
    const hooks = installHooks(tree);

    expect(replayStartTurn(hooks, tree)).toBeUndefined();
    replayReportTurn(hooks, tree);

    expect(hooks.write(report())).toBeUndefined();
    expect(hooks.warn).not.toHaveBeenCalled();
    expect(tree.hasSessionBelow).toHaveBeenCalledTimes(1);
    expect(tree.hasSessionBelow).toHaveBeenCalledWith(SESSION);
  });

  // The replay is the misfire: held against the turn alone, as the guard was
  // registered before the session tree was read, it writes the reply the
  // transcript holds, with the correction where the second bullet began. The
  // reply's closing question is left out: since test arc 7 that alone keeps
  // the guard off, as the next test shows.
  it("is the reply the transcript holds when a start is held against the turn alone", () => {
    const tree = sessionTree();
    const hooks = installHooks();

    expect(replayStartTurn(hooks, tree)).toBeUndefined();
    replayReportTurn(hooks, tree);

    const result = hooks.write(report());
    expect(result.message.content[0].text).toBe(`${BEFORE}${UNBACKED_BACKGROUND_CORRECTION}${AFTER}`);
    expect(hooks.warn).toHaveBeenCalledOnce();
  });

  it("leaves the reply as written, closing question and all, even held against the turn alone", () => {
    const tree = sessionTree();
    const hooks = installHooks();

    expect(replayStartTurn(hooks, tree)).toBeUndefined();
    replayReportTurn(hooks, tree);

    expect(hooks.write(report(REPLY))).toBeUndefined();
    expect(hooks.warn).not.toHaveBeenCalled();
  });

  it("a session that has started nobody is still corrected for the same sentence", () => {
    const tree = sessionTree();
    const hooks = installHooks(tree);
    replayReportTurn(hooks, tree);

    const result = hooks.write(report());
    expect(result.message.content[0].text).toBe(`${BEFORE}${UNBACKED_BACKGROUND_CORRECTION}${AFTER}`);
  });

  it.each([
    ["a promise to carry on", "I'll keep working on the list in the background while you're away."],
    ["a claimed start that reaches past the turn", "I've launched a background worker, so you can walk away now."],
    ["a claimed start with a horizon", "I've started a job that finishes the rest overnight."],
  ])("still corrects %s in the report, when the turn started nothing", (_name, sentence) => {
    const tree = sessionTree();
    const hooks = installHooks(tree);
    replayStartTurn(hooks, tree);
    replayReportTurn(hooks, tree);

    const result = hooks.write(report(`${REPORT}\n\n${sentence}`));
    expect(result.message.content[0].text).toBe(`${REPORT}\n\n${UNBACKED_BACKGROUND_CORRECTION}`);
    expect(hooks.warn).toHaveBeenCalledOnce();
  });

  it("corrects the sentence when the report turn asked for a start and was refused", () => {
    const tree = sessionTree();
    const hooks = installHooks(tree);
    replayStartTurn(hooks, tree);
    replayReportTurn(hooks, tree, [
      {
        name: "teammate",
        params: { action: "start", agentId: "nobody", message: "Check the list." },
        result: toolResult({ status: "error", error: "unknown agent" }),
      },
    ]);

    const result = hooks.write(report());
    expect(result.message.content[0].text).toContain(UNBACKED_BACKGROUND_CORRECTION);
  });

  it("a refused reply to the manager is not a refused start", () => {
    const tree = sessionTree();
    const hooks = installHooks(tree);
    replayStartTurn(hooks, tree);
    replayReportTurn(hooks, tree, [
      {
        name: "teammate",
        params: { action: "send", sessionKey: MANAGER_KEY, message: "Thanks." },
        result: toolResult({ status: "error", error: "session halted" }),
      },
    ]);

    expect(hooks.write(report())).toBeUndefined();
  });

  it("leaves the same sentence alone in a later turn the operator opens", () => {
    const tree = sessionTree();
    const hooks = installHooks(tree);
    replayStartTurn(hooks, tree);
    replayReportTurn(hooks, tree);
    hooks.write(report());
    hooks.write({ role: "user", content: "Who worked on it?", provenance: { kind: "external_user" } });

    expect(hooks.write(report("I started one manager on the General agent, and it ran one worker."))).toBeUndefined();
  });

  it("does not write the correction over a sentence it cannot check", () => {
    const tree = sessionTree();
    const hooks = installHooks({
      hasSessionBelow: () => {
        throw new Error("catalogue closed");
      },
    });
    replayStartTurn(hooks, tree);
    replayReportTurn(hooks, tree);

    expect(hooks.write(report())).toBeUndefined();
    expect(hooks.warn).toHaveBeenCalledOnce();
    expect(hooks.warn.mock.calls[0][0]).toContain("could not read the sessions below");
    expect(hooks.warn.mock.calls[0][0]).toContain("catalogue closed");
  });
});

// Test arc 7 on the dev host (2026-11-11): the main chat set up the arc, wrote
// a status line and a `waiting` journal entry, and asked the operator to
// confirm its staffing. The guard put "I have not started a background task
// or worker, so this work will stop after this response" in front of the
// question. The chat had started nobody and promised nothing; it was waiting
// on the operator. The reply is the transcript's, less its links, except its
// first sentence, which the guard replaced and nothing kept: what it has to
// be is a first-person "set up" or "created" with "run" or "task" in it, and
// the chat had just set up `arc-run-7`.
describe("a reply that hands the turn back to the operator (test arc 7)", () => {
  const STAFFING_QUESTION = [
    "I've set up arc-run-7 in this project's workspace: its folder and git repository, the top team, a goal, a plan and a draft of my directive. No web research is planned.",
    "",
    "Before I start the team, please confirm the staffing: one General agent as manager and two General agents as workers, one for each document. I'll keep top-level decisions here and report back with links to the finished pack.",
  ].join("\n");
  const AS_CORRECTED = [
    `${UNBACKED_BACKGROUND_CORRECTION} No web research is planned.`,
    "",
    "Before I start the team, please confirm the staffing: one General agent as manager and two General agents as workers, one for each document. I'll keep top-level decisions here and report back with links to the finished pack.",
  ].join("\n");

  const journal = (status: string, result: ToolResult = toolResult({ written: true, id: 51, who: "main" })) => ({
    name: "journal",
    params: {
      action: "write",
      kind: "status",
      scale: "task",
      urgency: "routine",
      status,
      note: "Staffing to the operator.",
    },
    result,
  });
  const STATUS_LINE: ToolCall = {
    name: "oc_subagents",
    params: { action: "status", message: "arc-run-7: waiting on the operator's staffing answer" },
    result: toolResult({ status: "ok", action: "status", sessionKey: SESSION }),
  };
  const SKELETON: ToolCall = {
    name: "exec",
    params: { command: "mkdir -p arc-run-7 && cd arc-run-7 && git init -q && git commit -qm skeleton --allow-empty" },
    result: toolResult({ status: "completed", exitCode: 0, durationMs: 120 }, "[workspace: Test Workspace]"),
  };

  /** The operator opens the turn, the chat sets up the arc and runs `calls`, then the reply is written. */
  function staffingTurn(calls: ToolCall[], reply = STAFFING_QUESTION) {
    const tree = sessionTree();
    const hooks = installHooks(tree);
    hooks.write({
      role: "user",
      content: "Run it as an arc, called arc-run-7.",
      provenance: { kind: "external_user" },
    });
    for (const call of [SKELETON, ...calls]) {
      replayToolCall(hooks, call, tree);
    }
    return { hooks, result: hooks.write({ role: "assistant", content: [{ type: "text", text: reply }] }) };
  }

  it("leaves the staffing question alone once the chat has written that it is waiting", () => {
    const { hooks, result } = staffingTurn([journal("waiting"), STATUS_LINE]);

    expect(result).toBeUndefined();
    expect(hooks.warn).not.toHaveBeenCalled();
  });

  it("is the reply the transcript holds when the turn wrote no waiting entry", () => {
    const { result } = staffingTurn([STATUS_LINE]);

    expect(result.message.content[0].text).toBe(AS_CORRECTED);
  });

  it("a later entry in the same turn that is active again ends the wait", () => {
    const { result } = staffingTurn([journal("waiting"), journal("active")]);

    expect(result.message.content[0].text).toBe(AS_CORRECTED);
  });

  it("a waiting entry the journal answered with status error does not count", () => {
    const refused = toolResult({ status: "error", error: "journal_unavailable", message: "closed" });
    const { result } = staffingTurn([journal("waiting", refused)]);

    expect(result.message.content[0].text).toBe(AS_CORRECTED);
  });

  it("a waiting entry the journal refused by throwing does not count", () => {
    const tree = sessionTree();
    const hooks = installHooks(tree);
    hooks.write({ role: "user", content: "Run it as an arc.", provenance: { kind: "external_user" } });
    hooks.afterToolCall({ toolName: "journal", params: journal("waiting").params, error: "kind is required" });

    const result = hooks.write({ role: "assistant", content: STAFFING_QUESTION });
    expect(result.message.content).toBe(AS_CORRECTED);
  });

  it("a waiting entry lapses as the turn's other records do, so a wake hours later is not covered", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { hooks } = staffingTurn([journal("waiting")]);
      vi.setSystemTime(Date.now() + 6 * 60 * 60_000 + 1);
      hooks.write({ role: "user", content: "[system] timer", provenance: { kind: "internal_system" } });

      const result = hooks.write({ role: "assistant", content: STAFFING_QUESTION });
      expect(result.message.content).toBe(AS_CORRECTED);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a waiting entry does not carry into the operator's next turn", () => {
    const { hooks } = staffingTurn([journal("waiting")]);
    hooks.write({ role: "user", content: "Yes, go ahead.", provenance: { kind: "external_user" } });

    const result = hooks.write({ role: "assistant", content: STAFFING_QUESTION });
    expect(result.message.content).toBe(AS_CORRECTED);
  });

  const SETUP = "I've created task T-9c33 for the guide.";

  it.each([
    ["a question mark", `${SETUP} Shall I start a worker on it?`],
    ["a question in bold", `${SETUP}\n\n**Shall I start a worker on it?**`],
    ["a quoted question", `${SETUP} Reply "go" or tell me what to change: "Shall I start it?"`],
    ["a question in brackets", `${SETUP} (Or would you rather write it yourself?)`],
    ["a full-width question mark", `${SETUP} 我现在开始吗？`],
    ["the Arabic question mark", `${SETUP} هل أبدأ الآن؟`],
    ["the Greek question mark", `${SETUP} Να ξεκινήσω τώρα\u037E`],
    ["a question and the options it offers", `${SETUP}\n\nWhich agent should write it?\n\n- General\n- Writer`],
    ["a list of questions", `${SETUP}\n\nTwo things before I start:\n1. Which agent?\n2. By when?`],
    ["a question and an exclamation", `${SETUP} Shall I start it?!`],
    ["a question and an emoji", `${SETUP} Shall I start it? 🙂`],
    ["an interrobang, which is a pictograph too", `${SETUP} Start it now\u2049`],
    ["a question in CJK quotation marks", `${SETUP} 「现在开始吗？」`],
    ["a question in German quotation marks", `${SETUP} „Soll ich anfangen?“`],
    [
      "a question and options that wrap",
      `${SETUP}\n\nWhich agent should write it?\n\n- General, the default for a short\n  document like this one\n- Writer`,
    ],
    ["even a promise", "I'll keep working on this in the background while you're away. Shall I send you the draft?"],
  ])("leaves a reply that ends by asking alone: %s", (_name, reply) => {
    const hooks = installHooks(sessionTree());

    expect(hooks.write({ role: "assistant", content: [{ type: "text", text: reply }] })).toBeUndefined();
    expect(hooks.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["a question earlier in the reply", `Shall I start? ${SETUP}`],
    ["a list after a statement", `${SETUP} It covers:\n- the opening\n- the close`],
    ["a semicolon, not the Greek mark", `${SETUP} It is ready;`],
    ["a question mark inside the last sentence", `${SETUP} It answers "who runs it?" for the volunteers.`],
    ["a heading over a closing list", `${SETUP}\n\n### What's next?\n\n- the checklist\n- the review`],
    ["trailing blank lines", `${SETUP}\n\n\n`],
  ])("still corrects a reply that does not end by asking: %s", (_name, reply) => {
    const hooks = installHooks(sessionTree());

    const result = hooks.write({ role: "assistant", content: [{ type: "text", text: reply }] });
    expect(result.message.content[0].text).toContain(UNBACKED_BACKGROUND_CORRECTION);
  });
});
