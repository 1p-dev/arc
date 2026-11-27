import { describe, expect, it } from "vitest";
import { ANTIGRAVITY_HARNESS, CLAUDE_HARNESS, CODEX_HARNESS } from "../../canon/harnesses/index.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import type { AcpRuntimeEvent } from "../runtime/types.js";
import { harnessClientCapabilities } from "./client-capabilities.js";
import type { HarnessConnection } from "./connection.js";
import { harnessUpdateEvent } from "./events.js";
import { type HarnessSubagentStatus, HarnessSubagentSessions } from "./subagent-sessions.js";
import { harnessSubagentStepChild, readHarnessSubagentCall } from "./subagent-steps.js";

/**
 * Antigravity CLI's subagents (A-1126-45, Frank: "map those subagents to our platform, the same way claudecode
 * works"). agy 1.5.18 gives a subagent no ACP session: its `invoke_subagent` call completes at once, and the child's
 * steps come on the parent's session with the child's conversation id as their ids' prefix. The rows below are a live
 * session's, trimmed, with its paths made neutral.
 */

/** Read as any definition is, by the shared client. */
const AGY: HarnessDefinition = ANTIGRAVITY_HARNESS;
const CHILD = "f4117c2a-2c2d-4233-80cf-e613febb4b8b";
const SECOND = "0b5e9d41-7c2a-4f3e-9d1b-2a6c8e4f7a10";
const BRIEF =
  'Create a standalone, dependency-free Node.js ESM "Hello, World!" application under `/home/sam/hello-world/`.';

const invoke = (toolCallId: string, role: string, rawInput: "text" | "object" = "text") => {
  const input = { Prompt: BRIEF, Role: role, TypeName: "self", Workspace: "inherit" };
  return {
    sessionUpdate: "tool_call",
    toolCallId,
    title: "Run invoke_subagent",
    kind: "other",
    status: "pending",
    rawInput: rawInput === "text" ? JSON.stringify(input) : input,
  };
};
const invoked = (toolCallId: string) => ({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
const childCall = (child: string, call: string, title: string) => ({
  sessionUpdate: "tool_call",
  toolCallId: `${child}:${call}`,
  title,
  kind: "execute",
  status: "pending",
  rawInput: JSON.stringify({ CommandLine: title }),
});
const childDone = (child: string, call: string, output: string) => ({
  sessionUpdate: "tool_call_update",
  toolCallId: `${child}:${call}`,
  status: "completed",
  content: [{ type: "content", content: { type: "text", text: output } }],
});
const parentCall = (call: string, title: string) => ({
  sessionUpdate: "tool_call",
  toolCallId: call,
  title,
  kind: "read",
  status: "pending",
});

describe("Antigravity CLI's subagent call and its child's steps", () => {
  const facts = (() => {
    const form = ANTIGRAVITY_HARNESS.acp.subagentSessions;
    if (form.form !== "prefixed-steps") {
      throw new Error("Antigravity CLI's subagents are prefixed steps");
    }
    return form.call;
  })();

  it("reads the call's name, brief and model from its input, as JSON text or an object", () => {
    for (const shape of ["text", "object"] as const) {
      expect(
        readHarnessSubagentCall(invoke("call_10946267357323078343", "JavaScript App Developer", shape), facts),
      ).toEqual({
        toolCallId: "call_10946267357323078343",
        title: "JavaScript App Developer",
        brief: BRIEF,
        inheritsModel: true,
      });
    }
    const custom = { ...invoke("call_1", "Reviewer", "object"), rawInput: { Prompt: BRIEF, TypeName: "reviewer" } };
    expect(readHarnessSubagentCall(custom, facts)).toEqual({
      toolCallId: "call_1",
      brief: BRIEF,
      inheritsModel: false,
    });
  });

  it("is no call for another step, its completion, or a child's own call of the same tool", () => {
    expect(readHarnessSubagentCall(parentCall("call_2", "Run mcp_player-one_journal"), facts)).toBeUndefined();
    expect(readHarnessSubagentCall({ ...invoked("call_3"), title: "Run invoke_subagent" }, facts)).toBeUndefined();
    expect(readHarnessSubagentCall(invoke(`${CHILD}:call_4`, "Helper"), facts)).toBeUndefined();
  });

  it("names a child by its steps' prefix, and none for the parent's own steps", () => {
    expect(harnessSubagentStepChild(childCall(CHILD, "call_15963107648417643353", "ls -la"))).toBe(CHILD);
    expect(harnessSubagentStepChild(childDone(CHILD.toUpperCase(), "call_1", "{}"))).toBe(CHILD);
    expect(
      harnessSubagentStepChild(parentCall("call_4640529463691412571", "File hello-world/index.js")),
    ).toBeUndefined();
    expect(harnessSubagentStepChild(parentCall("not-a-uuid:call_1", "x"))).toBeUndefined();
    expect(
      harnessSubagentStepChild({ sessionUpdate: "agent_message_chunk", toolCallId: `${CHILD}:call_1` }),
    ).toBeUndefined();
  });
});

type Recorded = {
  params: Record<string, unknown>;
  messages: string[];
  events: AcpRuntimeEvent[];
  statuses: Array<{ status: HarnessSubagentStatus; error?: string }>;
};

/** A parent session as live-session.ts drives it: news first, then the step the turn takes. */
function parent(definition: HarnessDefinition = ANTIGRAVITY_HARNESS) {
  const recorded: Recorded[] = [];
  const turn: AcpRuntimeEvent[] = [];
  const subagents = new HarnessSubagentSessions({
    parentSessionKey: "agent:agy:acp:parent",
    definition,
    rules: () => ({ readOnly: false }),
    record: (params) => {
      const record: Recorded = { params, messages: [], events: [], statuses: [] };
      recorded.push(record);
      return {
        message: (text) => record.messages.push(text),
        event: (event) => record.events.push(event),
        status: (status, error) => record.statuses.push({ status, ...(error ? { error } : {}) }),
      };
    },
  });
  const connection = { listensOn: () => false, listen: () => () => {} } as unknown as HarnessConnection;
  const hear = (update: unknown) => {
    if (subagents.heard(update, connection)) {
      return;
    }
    const event = harnessUpdateEvent(subagents.stepFor(update) ?? update, definition.acp);
    if (event) {
      turn.push(event);
    }
  };
  return { subagents, recorded, turn, hear };
}

const ids = (events: AcpRuntimeEvent[]) =>
  events.flatMap((event) => (event.type === "tool_call" && event.toolCallId ? [event.toolCallId] : []));

describe("Antigravity CLI's subagents as helper sessions", () => {
  it("makes one helper per call, named by its Role, briefed by its Prompt, on its parent's model", () => {
    const { recorded, hear } = parent();
    hear(invoke("call_10946267357323078343", "JavaScript App Developer"));
    hear(invoked("call_10946267357323078343"));

    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.params).toEqual({
      parentSessionKey: "agent:agy:acp:parent",
      harness: "antigravity",
      childSessionId: "call_10946267357323078343",
      title: "JavaScript App Developer",
      inheritsParentModel: true,
    });
    expect(recorded[0]?.messages).toEqual([BRIEF]);
    expect(recorded[0]?.statuses).toEqual([{ status: "running" }]);
  });

  it("shows the call as the parent's subagent step, with its brief and a link to the helper", () => {
    const { turn, hear } = parent();
    hear(invoke("call_10946267357323078343", "JavaScript App Developer"));
    hear(invoked("call_10946267357323078343"));

    expect(turn).toEqual([
      expect.objectContaining({
        type: "tool_call",
        toolCallId: "call_10946267357323078343",
        title: "JavaScript App Developer",
        subagent: true,
        childSessionId: "call_10946267357323078343",
        input: BRIEF,
      }),
      expect.objectContaining({
        toolCallId: "call_10946267357323078343",
        status: "completed",
        subagent: true,
        childSessionId: "call_10946267357323078343",
      }),
    ]);
  });

  it("gives the child its own steps and leaves the parent's own steps with the parent", () => {
    const { recorded, turn, hear } = parent();
    hear(parentCall("call_10946267357323079156", "Run mcp_player-one_journal"));
    hear(invoke("call_10946267357323078343", "JavaScript App Developer"));
    hear(invoked("call_10946267357323078343"));
    hear({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started the subagent." } });
    hear(childCall(CHILD, "call_15963107648417643353", "ls -la /home/sam && node -v"));
    hear(childDone(CHILD, "call_15963107648417643353", "Command exited with code 0."));
    hear(childCall(CHILD, "call_6644549715827786491", "File hello-world/package.json"));
    hear(childDone(CHILD, "call_6644549715827786491", "{}"));
    hear(parentCall("call_4640529463691412571", "File hello-world/package.json"));

    expect(ids(recorded[0]?.events ?? [])).toEqual([
      `${CHILD}:call_15963107648417643353`,
      `${CHILD}:call_15963107648417643353`,
      `${CHILD}:call_6644549715827786491`,
      `${CHILD}:call_6644549715827786491`,
    ]);
    expect(recorded[0]?.events[1]).toMatchObject({ status: "completed", output: "Command exited with code 0." });
    expect(ids(turn)).toEqual([
      "call_10946267357323079156",
      "call_10946267357323078343",
      "call_10946267357323078343",
      "call_4640529463691412571",
    ]);
    expect(turn.some((event) => event.type === "text_delta" && event.text === "Started the subagent.")).toBe(true);
  });

  it("ends a running child with its parent's turn: done, stopped or failed, and runs it again when it steps again", () => {
    const { subagents, recorded, hear } = parent();
    hear(invoke("call_1", "JavaScript App Developer"));
    hear(childCall(CHILD, "call_2", "ls"));
    subagents.turnEnded("done");
    subagents.turnEnded("done");
    expect(recorded[0]?.statuses).toEqual([{ status: "running" }, { status: "done" }]);

    hear(childCall(CHILD, "call_3", "npm test"));
    subagents.turnEnded("killed");
    hear(childCall(CHILD, "call_4", "npm start"));
    subagents.turnEnded("failed");
    expect(recorded[0]?.statuses.slice(2)).toEqual([
      { status: "running" },
      { status: "killed" },
      { status: "running" },
      { status: "failed", error: "The main chat's turn failed before this subagent finished." },
    ]);
    expect(recorded).toHaveLength(1);
  });

  it("keeps a child its parent waits on running through the parent's waiting text, and ends it with the turn", () => {
    // A live agy-pc chat's rows (27 Nov 2026): the parent said it was waiting, then read the child's reply and went on,
    // all in one prompt; the child ran on its own role (not `self`) and sent no step of its own. Its role and brief are
    // the call's; the rest of its input is not in the rows, so `TypeName` here is a stand-in for any role but `self`.
    const { subagents, recorded, turn, hear } = parent();
    const say = (text: string) => hear({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    hear(parentCall("call_4154910954576944900", "Run mcp_player-one_context_search"));
    hear(parentCall("call_4154910954576941275", "Run mcp_player-one_journal"));
    hear({
      ...invoke("call_4154910954576941746", "Word Counter", "object"),
      rawInput: { Prompt: "Count the words in: the quick brown fox", Role: "Word Counter", TypeName: "researcher" },
    });
    hear(invoked("call_4154910954576941746"));
    say("Waiting for the Word Counter subagent to reply.");
    hear({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Subagent returned the count." } });
    hear(parentCall("call_13161645588250233326", "Run mcp_player-one_journal"));
    say('The Word Counter subagent answered: There are 4 words in "the quick brown fox".');

    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.params.inheritsParentModel).toBeUndefined();
    expect(recorded[0]?.statuses).toEqual([{ status: "running" }]);
    expect(ids(turn)).toContain("call_13161645588250233326");

    subagents.turnEnded("done");
    expect(recorded[0]?.statuses).toEqual([{ status: "running" }, { status: "done" }]);
  });

  it("gives a second subagent in the same turn its own helper, in the order the calls came", () => {
    const { subagents, recorded, hear } = parent();
    hear(invoke("call_a", "JavaScript App Developer"));
    hear(invoked("call_a"));
    hear(invoke("call_b", "Test Writer"));
    hear(invoked("call_b"));
    hear(childCall(CHILD, "call_1", "File index.js"));
    hear(childCall(SECOND, "call_1", "File index.test.js"));
    hear(childDone(CHILD, "call_1", "{}"));
    hear(childDone(SECOND, "call_1", "{}"));
    subagents.turnEnded("done");

    expect(recorded.map((record) => record.params.title)).toEqual(["JavaScript App Developer", "Test Writer"]);
    expect(ids(recorded[0]?.events ?? [])).toEqual([`${CHILD}:call_1`, `${CHILD}:call_1`]);
    expect(ids(recorded[1]?.events ?? [])).toEqual([`${SECOND}:call_1`, `${SECOND}:call_1`]);
    expect(recorded.map((record) => record.statuses.at(-1)?.status)).toEqual(["done", "done"]);
  });

  it("makes a helper of a child whose call it never heard, named by its steps' prefix", () => {
    const { recorded, hear } = parent();
    hear(childCall(CHILD, "call_1", "ls"));
    expect(recorded.map((record) => record.params.childSessionId)).toEqual([CHILD]);
    expect(recorded[0]?.params.title).toBeUndefined();
    expect(recorded[0]?.events).toHaveLength(1);
  });

  it("fails a child still running when the parent's session goes", () => {
    const { subagents, recorded, hear } = parent();
    hear(invoke("call_1", "JavaScript App Developer"));
    subagents.closed();
    expect(recorded[0]?.statuses.at(-1)).toEqual({
      status: "failed",
      error: "The harness session ended before this subagent finished.",
    });
  });

  it("leaves a parent with no subagents as it was: every update its turn's, no helper", () => {
    const { subagents, recorded, turn, hear } = parent();
    const updates = [
      parentCall("call_1202333699459469074", "Run mcp_player-one_context_search"),
      { sessionUpdate: "tool_call_update", toolCallId: "call_1202333699459469074", status: "completed" },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking." } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I am a coding agent." } },
    ];
    for (const update of updates) {
      expect(subagents.stepFor(update)).toBeUndefined();
      hear(update);
    }
    subagents.turnEnded("done");
    expect(recorded).toEqual([]);
    expect(turn).toEqual(updates.map((update) => harnessUpdateEvent(update, AGY.acp)));
  });
});

describe("the other forms, unchanged by Antigravity CLI's", () => {
  it("asks for subagent sessions only for a harness whose subagents are sessions", () => {
    expect(harnessClientCapabilities(CLAUDE_HARNESS)).toEqual({ subagents: {} });
    expect(harnessClientCapabilities(CODEX_HARNESS)).toEqual({});
    expect(harnessClientCapabilities(ANTIGRAVITY_HARNESS)).toEqual({});
  });

  it("takes no prefixed step or invoke_subagent call from Claude Code, and its turn's end ends no child", () => {
    const { subagents, recorded, turn, hear } = parent(CLAUDE_HARNESS);
    hear(invoke("call_1", "JavaScript App Developer"));
    hear(childCall(CHILD, "call_2", "ls"));
    expect(recorded).toEqual([]);
    expect(ids(turn)).toEqual(["call_1", `${CHILD}:call_2`]);

    hear({ sessionUpdate: "subagent_update", sessionId: "task-1", title: "Review", state: { state: "running" } });
    subagents.turnEnded("done");
    expect(recorded[0]?.statuses).toEqual([{ status: "running" }]);
  });
});
