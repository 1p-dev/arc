import { describe, expect, it } from "vitest";
import { HARNESSES } from "../../canon/harnesses/index.js";
import { HUNT_AFTER_CALLS, HarnessNudgeObserver, isHuntingCall } from "./observer.js";

/**
 * What the memory nudges see of a harness session (`observer.ts`): calls since its last memory search, a hunting call
 * after enough of them, its context fill, and each compaction as a new generation; read from its ACP updates, with
 * what differs between harnesses taken from their definitions.
 */

let next = 0;
const call = (title: string, kind = "read") => ({
  sessionUpdate: "tool_call",
  toolCallId: `t${++next}`,
  title,
  kind,
  status: "pending",
});
const usage = (used: number, size = 1_000_000) => ({ sessionUpdate: "usage_update", used, size });

function callsOf(observer: HarnessNudgeObserver, n: number) {
  for (let i = 0; i < n; i++) {
    observer.heard(call("Read file"));
  }
}

describe("a hunting call", () => {
  it.each([
    ["search kind", { kind: "search", title: "Grep foo" }],
    ["grep", { kind: "execute", title: "grep -rn foo runtime/src" }],
    ["rg after cd", { kind: "execute", title: "cd ~/w && rg -n foo" }],
    ["git grep", { kind: "execute", title: "git grep -n foo" }],
    ["find in backticks", { kind: "execute", title: "`find . -name x`" }],
  ])("is %s", (_name, update) => {
    expect(isHuntingCall(update)).toBe(true);
  });

  it.each([
    ["a file read", { kind: "read", title: "grep.ts" }],
    ["a word inside another", { kind: "execute", title: "cat findings.md" }],
    ["a build", { kind: "execute", title: "pnpm build" }],
  ])("is not %s", (_name, update) => {
    expect(isHuntingCall(update)).toBe(false);
  });
});

describe("what the observer sees", () => {
  it("marks hunting only after more than the threshold (60) of calls with no memory search", () => {
    expect(HUNT_AFTER_CALLS).toBe(60);
    const observer = new HarnessNudgeObserver(HARNESSES.claude);
    callsOf(observer, HUNT_AFTER_CALLS - 1);
    observer.heard(call("grep -rn foo", "execute"));
    expect(observer.view.hunting).toBe(false);

    observer.heard(call("grep -rn bar", "execute"));
    expect(observer.view).toMatchObject({ hunting: true, callsSinceSearch: HUNT_AFTER_CALLS + 1 });
  });

  it("starts the count again at a memory search, by the title each harness's definition declares", () => {
    for (const id of ["claude", "codex", "antigravity"] as const) {
      const definition = HARNESSES[id];
      const observer = new HarnessNudgeObserver(definition);
      callsOf(observer, HUNT_AFTER_CALLS);
      observer.heard(call("rg foo", "execute"));
      expect(observer.view.hunting).toBe(true);

      observer.heard(call(definition.acp.memorySearchCall!.title, "execute"));

      expect(observer.view).toMatchObject({ hunting: false, callsSinceSearch: 0, calls: HUNT_AFTER_CALLS + 1 });
      expect(observer.takeSearched()).toBe(true);
      expect(observer.takeSearched()).toBe(false);
    }
  });

  it("counts a call once, at its start, not at its updates", () => {
    const observer = new HarnessNudgeObserver(HARNESSES.claude);
    observer.heard({ sessionUpdate: "tool_call", toolCallId: "a", title: "Read", kind: "read" });
    observer.heard({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
    expect(observer.view.calls).toBe(1);
  });

  it("reads a declared compaction call as a new generation, forgets the old fill, and does not count it as a call", () => {
    const observer = new HarnessNudgeObserver(HARNESSES.codex);
    observer.heard(usage(240_000, 272_000));
    observer.heard({ sessionUpdate: "tool_call", toolCallId: "c", title: "Compact conversation", kind: "think" });
    observer.heard({
      sessionUpdate: "tool_call_update",
      toolCallId: "c",
      title: "Compact conversation",
      status: "completed",
    });

    // The fill it had was the old generation's: forgotten until the harness reports the new one.
    expect(observer.view).toMatchObject({ generation: 1, calls: 0, size: 272_000 });
    expect(observer.view.used).toBeUndefined();
    observer.heard(usage(30_000, 272_000));
    expect(observer.view).toMatchObject({ generation: 1, used: 30_000 });
  });

  it("reads a fall of used to under half as a compaction where the harness declares no compaction call", () => {
    const observer = new HarnessNudgeObserver(HARNESSES.antigravity);
    observer.heard(usage(800_000));
    observer.heard(usage(500_000));
    expect(observer.view.generation).toBe(0);
    observer.heard(usage(100_000));
    expect(observer.view).toMatchObject({ generation: 1, used: 100_000 });
  });

  it("does not read a fall as a compaction where the harness declares its compaction call", () => {
    const observer = new HarnessNudgeObserver(HARNESSES.claude);
    observer.heard(usage(800_000));
    observer.heard(usage(100_000));
    expect(observer.view.generation).toBe(0);
  });

  it("ignores what is neither a call nor usage for memory rules, and counts non-empty reply chunks as one step per segment", () => {
    const observer = new HarnessNudgeObserver(HARNESSES.claude);
    observer.heard(null);
    observer.heard("text");
    observer.heard({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "   " } });
    observer.heard({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "grep" } });
    observer.heard({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " more" } });
    observer.heard({ sessionUpdate: "usage_update", used: "lots" });
    expect(observer.view).toEqual({ callsSinceSearch: 0, calls: 0, steps: 1, hunting: false, generation: 0 });
  });

  it("counts every non-compaction tool call (including memory searches) and each contiguous reply segment as assistant steps", () => {
    const observer = new HarnessNudgeObserver(HARNESSES.claude);
    observer.heard({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First " } });
    observer.heard({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply." } });
    expect(observer.view.steps).toBe(1);

    // A tool call closes the reply segment and counts as a step; its updates do not.
    observer.heard(call("Read file"));
    observer.heard({ sessionUpdate: "tool_call_update", toolCallId: `t${next}`, status: "completed" });
    expect(observer.view.steps).toBe(2);

    // A memory search tool call resets R1's callsSinceSearch, leaves R1's calls alone, and counts as an assistant step.
    const searchId = `t${++next}`;
    observer.heard({
      sessionUpdate: "tool_call",
      toolCallId: searchId,
      title: HARNESSES.claude.acp.memorySearchCall!.title,
      kind: "other",
    });
    observer.heard({
      sessionUpdate: "tool_call_update",
      toolCallId: searchId,
      title: HARNESSES.claude.acp.memorySearchCall!.title,
      status: "completed",
    });
    expect(observer.view).toMatchObject({ callsSinceSearch: 0, calls: 1, steps: 3 });

    // A compaction tool call is not an assistant step.
    observer.heard({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Compact conversation", kind: "think" });
    expect(observer.view.steps).toBe(3);

    // Reply after a tool call counts as a new step; turnEnded closes it so the next turn's reply counts too.
    observer.heard({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
    expect(observer.view.steps).toBe(4);
    observer.turnEnded();
    observer.heard({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Next turn." } });
    expect(observer.view.steps).toBe(5);
  });
});
