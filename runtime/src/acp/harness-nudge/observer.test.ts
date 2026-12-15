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

  it("tracks searched repos from context_search rawInput, flags unsearched git/gh repos, and clears at compaction", () => {
    const observer = new HarnessNudgeObserver(HARNESSES.claude);
    observer.heard({
      sessionUpdate: "tool_call",
      toolCallId: "s1",
      title: HARNESSES.claude.acp.memorySearchCall!.title,
      kind: "other",
      rawInput: { query: "start", repos: ["1p-dev/arc"] },
    });

    // Already searched repo (via -R, -C, or worktree path) is not flagged.
    observer.heard(call("gh pr diff 1265 -R 1p-dev/arc", "execute"));
    observer.heard(call("git -C ~/workspace/arc/.worktrees/T-1212-r2 diff", "execute"));
    expect(observer.view.unsearchedRepos).toBeUndefined();

    // Non-git and metadata-only commands are untouched.
    observer.heard(call("pnpm --dir runtime test", "execute"));
    observer.heard(call("gh pr list --repo Acme-Org/Acme.Orders --state open --limit 10", "execute"));
    observer.heard(call("git -C ~/repos/Acme.Orders.Coop status", "execute"));
    expect(observer.view.unsearchedRepos).toBeUndefined();

    // Moving to a second unsearched repo flags it (on code read/diff).
    observer.heard(call("git -C ~/repos/Acme.Orders.Coop diff", "execute"));
    expect(observer.view.unsearchedRepos).toEqual([{ display: "Acme.Orders.Coop", bare: "acme.orders.coop" }]);

    // Searching that repo clears it from unsearchedRepos.
    observer.heard({
      sessionUpdate: "tool_call",
      toolCallId: "s2",
      title: HARNESSES.claude.acp.memorySearchCall!.title,
      kind: "other",
      rawInput: { query: "second repo", repos: ["Acme-Org/Acme.Orders.Coop"] },
    });
    expect(observer.view.unsearchedRepos).toBeUndefined();

    // Compaction clears the searched set so touching 1p-dev/arc code again re-arms R2.
    observer.heard({ sessionUpdate: "tool_call", toolCallId: "c2", title: "Compact conversation", kind: "think" });
    expect(observer.view.generation).toBe(1);
    observer.heard(call("gh pr diff 1265 -R 1p-dev/arc", "execute"));
    expect(observer.view.unsearchedRepos).toEqual([{ display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" }]);
  });

  it("clears searched repos on Antigravity usage-fall compaction and reads lazy MCP context_search rawInput", () => {
    const observer = new HarnessNudgeObserver(HARNESSES.antigravity);
    observer.heard(usage(800_000));
    observer.heard({
      sessionUpdate: "tool_call",
      toolCallId: "a1",
      title: "MCP Tool context_search",
      kind: "execute",
      rawInput: JSON.stringify({
        ServerName: "player-one",
        ToolName: "context_search",
        Arguments: { query: "rules", repos: ["1p-dev/arc"] },
      }),
    });
    expect(observer.view.searchedInGeneration).toBe(true);
    observer.heard(call("git -C ~/workspace/arc/.worktrees/T-1212 diff", "execute"));
    expect(observer.view.unsearchedRepos).toBeUndefined();

    // Usage drop to under half signals compaction, forgets the searched set, and resets searchedInGeneration, while
    // retaining identity-only owner/repo knowledge so bare worktree paths still name `1p-dev/arc`.
    observer.heard(usage(120_000));
    expect(observer.view.generation).toBe(1);
    expect(observer.view.searchedInGeneration).toBeUndefined();
    observer.heard(call("git -C ~/workspace/arc/.worktrees/T-1212 diff", "execute"));
    expect(observer.view.unsearchedRepos).toEqual([{ display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" }]);

    // Listing named_sources does not mark searchedInGeneration; a plain search does.
    observer.heard({
      sessionUpdate: "tool_call",
      toolCallId: "a2",
      title: "MCP Tool context_search",
      kind: "execute",
      rawInput: JSON.stringify({
        ServerName: "player-one",
        ToolName: "context_search",
        Arguments: { action: "named_sources" },
      }),
    });
    expect(observer.view.searchedInGeneration).toBeUndefined();
    observer.heard({
      sessionUpdate: "tool_call",
      toolCallId: "a3",
      title: "MCP Tool context_search",
      kind: "execute",
      rawInput: JSON.stringify({
        ServerName: "player-one",
        ToolName: "context_search",
        Arguments: { query: "harness nudge" },
      }),
    });
    expect(observer.view.searchedInGeneration).toBe(true);
  });

  it("keeps absorbKnownRepos identity-only (never marks searched), deduplicates bare+full, and leaves ambiguous bare unresolved", () => {
    const observer = new HarnessNudgeObserver(HARNESSES.antigravity);

    // Absorbing connected repos never marks anything searched, but upgrades bare paths to canonical owner/repo.
    observer.absorbKnownRepos(["1p-dev/arc", "Acme-Org/Acme.Shops.Coop"]);
    observer.heard(call("git -C ~/workspace/arc/.worktrees/T-1212 diff", "execute"));
    observer.heard(call("gh pr diff 1274 -R 1p-dev/arc", "execute"));
    expect(observer.view.unsearchedRepos).toEqual([{ display: "1p-dev/arc", full: "1p-dev/arc", bare: "arc" }]);

    // File read tool calls in a clone also flag unsearched repos using canonical owner/repo.
    observer.heard({
      sessionUpdate: "tool_call",
      toolCallId: "r-coop",
      title: "File repos/Acme.Shops.Coop/docs/technical.md",
      kind: "read",
      status: "pending",
    });
    expect(observer.view.unsearchedRepos).toContainEqual({
      display: "Acme-Org/Acme.Shops.Coop",
      full: "acme-org/acme.shops.coop",
      bare: "acme.shops.coop",
    });

    // Discovering a second owner for the same bare name reverts a bare touch back to unresolved while keeping explicit full.
    observer.heard(call("git -C ~/repos/fold diff", "execute"));
    observer.absorbKnownRepos(["1p-dev/fold"]);
    expect(observer.view.unsearchedRepos).toContainEqual({ display: "1p-dev/fold", full: "1p-dev/fold", bare: "fold" });

    observer.absorbKnownRepos(["other-org/fold"]);
    expect(observer.view.unsearchedRepos).toContainEqual({ display: "fold", bare: "fold" });
    expect(observer.view.ambiguousBareRepos).toEqual(["fold"]);

    // Searching only one owner does not suppress an ambiguous bare touch.
    observer.heard({
      sessionUpdate: "tool_call",
      toolCallId: "s-fold",
      title: "MCP Tool context_search",
      kind: "execute",
      rawInput: JSON.stringify({
        ServerName: "player-one",
        ToolName: "context_search",
        Arguments: { query: "fold", repos: ["1p-dev/fold"] },
      }),
    });
    expect(observer.view.unsearchedRepos).toContainEqual({ display: "fold", bare: "fold" });
  });
});
