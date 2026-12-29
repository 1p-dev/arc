import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({ logs: [] as string[] }));

vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      return name === "harness-nudge"
        ? {
            ...logger,
            info: (line: string) => void hoisted.logs.push(line),
            warn: (line: string) => void hoisted.logs.push(line),
          }
        : logger;
    },
  };
});

const { HARNESSES } = await import("../../canon/harnesses/index.js");
const { ACTED_WITHIN_CALLS, createCachedConnectedReposReader, HarnessNudges } = await import("./engine.js");
const { HUNT_AFTER_CALLS } = await import("./observer.js");
type HarnessNudge = import("./engine.js").HarnessNudge;
type AcpSteerOutcome = import("../runtime/types.js").AcpSteerOutcome;

/**
 * The engine (`engine.ts`): at a seam it sends the nudge the rule table says is due through the harness's steer, one
 * at a time; waits for another seam when a call started meanwhile or no turn took it; stops for a harness that cannot
 * steer; logs each attempt and whether a memory search followed, with counts and never the text.
 */

const KEY = "agent:claude:acp:22222222-2222-2222-2222-222222222222";
let next = 0;
const call = (title: string, kind = "read") => ({ sessionUpdate: "tool_call", toolCallId: `t${++next}`, title, kind });
const search = () => call(HARNESSES.claude.acp.memorySearchCall!.title, "other");

function engine(outcomes: AcpSteerOutcome[] = [], inFlight = () => 0, settle = async () => {}) {
  const sent: HarnessNudge[] = [];
  const nudges = new HarnessNudges(KEY, HARNESSES.claude, {
    deliver: async (nudge) => {
      sent.push(nudge);
      return outcomes.shift() ?? "injected";
    },
    callsInFlight: inFlight,
    settle,
  });
  const hunt = () => {
    for (let i = 0; i < HUNT_AFTER_CALLS; i++) {
      nudges.heard(call("Read file"));
    }
    nudges.heard(call("rg -n foo", "execute"));
  };
  return { nudges, sent, hunt };
}

beforeEach(() => {
  hoisted.logs.length = 0;
});

describe("the memory nudges at a seam", () => {
  it("sends nothing when nothing is due", async () => {
    const { nudges, sent } = engine();
    nudges.heard(call("Read file"));
    await nudges.atSeam();
    expect(sent).toEqual([]);
    expect(hoisted.logs).toEqual([]);
  });

  it("sends R1 after a hunt, tagged as Arc's for the harness and plain for its chat, and logs no text", async () => {
    const { nudges, sent, hunt } = engine();
    hunt();
    await nudges.atSeam();

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ sessionKey: KEY, rule: "R1" });
    expect(sent[0]?.harnessText).toBe(
      `[System notice from Arc (memory-nudge). Not the operator, and not your manager.] ${sent[0]?.chatText}`,
    );
    expect(hoisted.logs).toEqual([
      `evt=harness-nudge rule=R1 session=${KEY} harness=claude delivered=injected calls=${HUNT_AFTER_CALLS + 1} used=unknown size=unknown`,
    ]);
    // Once sent, the cool-down holds it.
    await nudges.atSeam();
    expect(sent).toHaveLength(1);
  });

  it("waits for the next seam when a call started while it settled after the seam", async () => {
    let running = 0;
    // The harness starts a call in the moment after the seam.
    const { nudges, sent, hunt } = engine(
      [],
      () => running,
      async () => void (running = 1),
    );
    hunt();
    await nudges.atSeam();
    expect(sent).toEqual([]);
    expect(hoisted.logs).toEqual([]);

    const later = engine([], () => 0);
    later.hunt();
    await later.nudges.atSeam();
    expect(later.sent.map((nudge) => nudge.rule)).toEqual(["R1"]);
  });

  it("takes a seam only from a call ending, completed or failed, with no other call of the turn running", async () => {
    for (const status of ["completed", "failed"]) {
      const { nudges, sent, hunt } = engine();
      hunt();
      nudges.turnHeard({ sessionUpdate: "tool_call_update", toolCallId: "x", status }, 0);
      await vi.waitFor(() => expect(sent).toHaveLength(1));
    }
    const { nudges, sent, hunt } = engine();
    hunt();
    nudges.turnHeard({ sessionUpdate: "tool_call_update", toolCallId: "x", status: "completed" }, 1);
    nudges.turnHeard({ sessionUpdate: "tool_call_update", toolCallId: "x", status: "in_progress" }, 0);
    nudges.turnHeard({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } }, 0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent).toEqual([]);
  });

  it("starts R1's count again for a new job, and keeps its cool-down across jobs", async () => {
    const { nudges, sent, hunt } = engine();
    for (let i = 0; i < 3; i++) {
      hunt();
      hunt();
      await nudges.atSeam();
    }
    expect(sent).toHaveLength(3);
    hunt();
    hunt();
    await nudges.atSeam();
    expect(sent).toHaveLength(3);

    // A new prompt: the cap starts again, but not before the cool-down since the last one has passed.
    nudges.jobStarted();
    const fresh = engine();
    fresh.hunt();
    await fresh.nudges.atSeam();
    fresh.nudges.jobStarted();
    fresh.nudges.heard(call("rg -n foo", "execute"));
    await fresh.nudges.atSeam();
    expect(fresh.sent).toHaveLength(1);
    fresh.hunt();
    await fresh.nudges.atSeam();
    expect(fresh.sent).toHaveLength(2);

    await nudges.atSeam();
    expect(sent).toHaveLength(4);
  });

  it("tries again at the next seam when no turn took it, and counts a failed one as sent", async () => {
    const { nudges, sent, hunt } = engine(["no-turn", "failed"]);
    hunt();
    await nudges.atSeam();
    await nudges.atSeam();
    await nudges.atSeam();
    expect(sent.map((nudge) => nudge.rule)).toEqual(["R1", "R1"]);
    expect(hoisted.logs.map((line) => /delivered=(\S+)/u.exec(line)?.[1])).toEqual(["no-turn", "failed"]);
  });

  it("stops for a session whose harness cannot steer", async () => {
    const { nudges, sent, hunt } = engine(["unsupported"]);
    hunt();
    await nudges.atSeam();
    nudges.jobStarted();
    hunt();
    await nudges.atSeam();
    expect(sent).toHaveLength(1);
  });

  it("sends one at a time", async () => {
    let release: (outcome: AcpSteerOutcome) => void = () => {};
    const sent: HarnessNudge[] = [];
    const nudges = new HarnessNudges(KEY, HARNESSES.claude, {
      deliver: async (nudge) => {
        sent.push(nudge);
        return await new Promise<AcpSteerOutcome>((resolve) => (release = resolve));
      },
      callsInFlight: () => 0,
      settle: async () => {},
    });
    for (let i = 0; i <= HUNT_AFTER_CALLS; i++) {
      nudges.heard(call("grep -rn x", "execute"));
    }
    const first = nudges.atSeam();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await nudges.atSeam();
    release("injected");
    await first;
    expect(sent).toHaveLength(1);
  });

  it("logs that the harness acted when a memory search follows within the window, and that it did not otherwise", async () => {
    const acted = engine();
    acted.hunt();
    await acted.nudges.atSeam();
    acted.nudges.heard(call("Read file"));
    acted.nudges.heard(search());
    expect(hoisted.logs.at(-1)).toBe(`evt=harness-nudge-acted rule=R1 session=${KEY} acted=yes calls=1`);

    const ignored = engine();
    ignored.hunt();
    await ignored.nudges.atSeam();
    for (let i = 0; i < ACTED_WITHIN_CALLS; i++) {
      ignored.nudges.heard(call("Read file"));
    }
    ignored.nudges.heard(search());
    expect(hoisted.logs.filter((line) => line.startsWith("evt=harness-nudge-acted")).at(-1)).toBe(
      `evt=harness-nudge-acted rule=R1 session=${KEY} acted=no calls=${ACTED_WITHIN_CALLS}`,
    );
  });

  // The #643 review's P1: the adapters end the compaction call before they send the new fill, and that end is a seam.
  it("sends R4 near the harness's own compaction once, not on the old fill at the compaction's end, and again near the next", async () => {
    const { nudges, sent } = engine();
    nudges.heard({ sessionUpdate: "usage_update", used: 900_000, size: 1_000_000 });
    await nudges.atSeam();
    await nudges.atSeam();
    expect(sent.map((nudge) => nudge.rule)).toEqual(["R4"]);
    expect(sent[0]?.harnessText).toMatch(/^\[System notice from Arc \(compaction-near\)\./u);

    // In the order claude-agent-acp 0.109.0 sends it: the call starts, ends (a seam), then the new fill comes.
    const compaction = { toolCallId: "c1", title: "Compact conversation" };
    nudges.heard({ sessionUpdate: "tool_call", ...compaction, kind: "think", status: "in_progress" });
    const end = { sessionUpdate: "tool_call_update", ...compaction, status: "completed" };
    nudges.heard(end);
    nudges.turnHeard(end, 0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    nudges.heard({ sessionUpdate: "usage_update", used: 60_000, size: 1_000_000 });
    await nudges.atSeam();
    expect(sent).toHaveLength(1);

    nudges.heard({ sessionUpdate: "usage_update", used: 890_000, size: 1_000_000 });
    await nudges.atSeam();
    expect(sent.map((nudge) => nudge.rule)).toEqual(["R4", "R4"]);
  });
});

describe("the 200-step drift nudge for arc harness workers", () => {
  const EXACT_DRIFT_TEXT =
    "LLMs often drift off target after long periods of work, forget their original task, have you done that? If so, please correct";
  const reply = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

  function arcEngine(options?: {
    sessionKey?: string;
    harness?: keyof typeof HARNESSES;
    inArc?: boolean;
    initialDrift?: { steps: number; bucket: number };
    outcomes?: AcpSteerOutcome[];
  }) {
    const sent: HarnessNudge[] = [];
    const persisted: Array<{ steps: number; bucket: number; flush: boolean }> = [];
    const outcomes = [...(options?.outcomes ?? [])];
    const nudges = new HarnessNudges(options?.sessionKey ?? KEY, HARNESSES[options?.harness ?? "antigravity"], {
      deliver: async (nudge) => {
        sent.push(nudge);
        return outcomes.shift() ?? "injected";
      },
      callsInFlight: () => 0,
      settle: async () => {},
      isInArc: async () => options?.inArc ?? true,
      ...(options?.initialDrift ? { initialDrift: () => options.initialDrift! } : {}),
      persistDrift: (state, { flush }) => void persisted.push({ ...state, flush }),
    });
    return { nudges, sent, persisted };
  }

  it("fires at 200, 400, ... across tool calls and replies, never sooner, with exact text and no acted watch", async () => {
    const { nudges, sent, persisted } = arcEngine({ harness: "antigravity" });

    // 100 replies + 99 tool calls = 199 steps: never fires before 200.
    for (let i = 0; i < 99; i++) {
      nudges.heard(reply(`note ${i}`));
      nudges.heard(call("Read file"));
    }
    nudges.heard(reply("note 99"));
    await nudges.atSeam();
    expect(sent).toEqual([]);

    // Step 200: fires with exact text under Arc's standard system-notice marker.
    nudges.heard(call("Read file"));
    await nudges.atSeam();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      sessionKey: KEY,
      rule: "drift",
      chatText: EXACT_DRIFT_TEXT,
      harnessText: `[System notice from Arc (drift-check). Not the operator, and not your manager.] ${EXACT_DRIFT_TEXT}`,
    });
    expect(persisted).toEqual([{ steps: 200, bucket: 1, flush: true }]);
    expect(hoisted.logs).toEqual([
      `evt=harness-nudge rule=drift session=${KEY} harness=antigravity delivered=injected steps=200`,
    ]);

    // Continues across turns (jobStarted does not reset step count) and does not re-fire until 400.
    nudges.turnEnded();
    nudges.jobStarted();
    for (let i = 0; i < 199; i++) {
      nudges.heard(call("Read file"));
    }
    await nudges.atSeam();
    expect(sent).toHaveLength(1);
    // No memory-search acted log was emitted for the drift nudge.
    expect(hoisted.logs.filter((line) => line.startsWith("evt=harness-nudge-acted"))).toEqual([]);

    // Step 400: fires a second time.
    nudges.heard(call("Read file"));
    await nudges.atSeam();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.rule).toBe("drift");
    expect(sent[1]?.chatText).toBe(EXACT_DRIFT_TEXT);
    expect(persisted.at(-1)).toEqual({ steps: 400, bucket: 2, flush: true });
  });

  it("never fires outside an arc or for embedded agent sessions", async () => {
    const outside = arcEngine({ inArc: false });
    for (let i = 0; i < 250; i++) {
      outside.nudges.heard(call("Read file"));
    }
    await outside.nudges.atSeam();
    expect(outside.sent).toEqual([]);

    const embedded = arcEngine({
      sessionKey: "agent:arc-manager:subagent:a2a-c43eb3df-9336-42fe-a2a1-3f20d7cf560e",
      inArc: true,
    });
    for (let i = 0; i < 250; i++) {
      embedded.nudges.heard(call("Read file"));
    }
    await embedded.nudges.atSeam();
    expect(embedded.sent).toEqual([]);
  });

  it("never coincides with the memory nudge: sends R1 at the first seam and drift separately on the next step", async () => {
    const { nudges, sent } = arcEngine({ harness: "claude", inArc: true });
    for (let i = 0; i < 199; i++) {
      nudges.heard(call("Read file"));
    }
    // Step 200 is a hunting call after 199 calls without memory search: both R1 and drift are due.
    nudges.heard(call("rg -n target", "execute"));
    await nudges.atSeam();
    expect(sent.map((nudge) => nudge.rule)).toEqual(["R1"]);
    expect(sent[0]?.harnessText).not.toContain(EXACT_DRIFT_TEXT);

    // Step 201 seam: R1 is on cool-down, so drift fires alone in its own separate message.
    nudges.heard(call("Read file"));
    await nudges.atSeam();
    expect(sent.map((nudge) => nudge.rule)).toEqual(["R1", "drift"]);
    expect(sent[1]?.chatText).toBe(EXACT_DRIFT_TEXT);
    expect(sent[1]?.harnessText).not.toContain("searching memory");
  });

  it("resumes persisted step count and bucket across restarts without recounting or re-firing", async () => {
    const resumed = arcEngine({ initialDrift: { steps: 199, bucket: 0 } });
    resumed.nudges.heard(call("Read file"));
    await resumed.nudges.atSeam();
    expect(resumed.sent.map((nudge) => nudge.rule)).toEqual(["drift"]);

    const alreadyNudged = arcEngine({ initialDrift: { steps: 210, bucket: 1 } });
    alreadyNudged.nudges.heard(call("Read file"));
    await alreadyNudged.nudges.atSeam();
    expect(alreadyNudged.sent).toEqual([]);
  });
});

describe("R2, mid-job unsearched repository nudge in the engine", () => {
  function r2Engine(options?: {
    harness?: keyof typeof HARNESSES;
    readSearchedRepos?: () => readonly string[];
    readConnectedRepos?: () => readonly string[] | Promise<readonly string[]>;
    inArc?: boolean;
  }) {
    const sent: HarnessNudge[] = [];
    const harness = HARNESSES[options?.harness ?? "claude"];
    const nudges = new HarnessNudges(KEY, harness, {
      deliver: async (nudge) => {
        sent.push(nudge);
        return "injected";
      },
      callsInFlight: () => 0,
      settle: async () => {},
      ...(options?.readSearchedRepos ? { readSearchedRepos: options.readSearchedRepos } : {}),
      ...(options?.readConnectedRepos ? { readConnectedRepos: options.readConnectedRepos } : {}),
      ...(options?.inArc ? { isInArc: async () => true } : {}),
    });
    return { nudges, sent, harness };
  }

  it("nudges once on an unsearched git repo, stays silent on a searched repo, and re-arms after compaction", async () => {
    const { nudges, sent, harness } = r2Engine();
    nudges.heard({
      sessionUpdate: "tool_call",
      toolCallId: "s1",
      title: harness.acp.memorySearchCall!.title,
      kind: "other",
      rawInput: { query: "start", repos: ["1p-dev/arc"] },
    });
    nudges.heard(call("git -C ~/dev/git/1p/arc/.worktrees/T-1212 diff", "execute"));
    await nudges.atSeam();
    expect(sent).toEqual([]);

    // Moving to a second unsearched repo fires R2 once.
    nudges.heard(call("git -C ~/repos/Acme.Orders.Coop diff", "execute"));
    await nudges.atSeam();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      sessionKey: KEY,
      rule: "R2",
      chatText:
        "You're working in Acme.Orders.Coop but haven't searched its memory in this context. Search it first: context_search with repos: [\"Acme.Orders.Coop\"].",
      harnessText:
        "[System notice from Arc (repo-memory-nudge). Not the operator, and not your manager.] You're working in Acme.Orders.Coop but haven't searched its memory in this context. Search it first: context_search with repos: [\"Acme.Orders.Coop\"].",
    });

    // A second git code-read call on the same repo does not nudge again in this generation.
    nudges.heard(call("git -C ~/repos/Acme.Orders.Coop log -p -2", "execute"));
    await nudges.atSeam();
    expect(sent).toHaveLength(1);

    // Searching memory logs acted=yes for R2.
    nudges.heard({
      sessionUpdate: "tool_call",
      toolCallId: "s2",
      title: harness.acp.memorySearchCall!.title,
      kind: "other",
      rawInput: { query: "dsp", repos: ["Acme-Org/Acme.Orders.Coop"] },
    });
    expect(hoisted.logs.at(-1)).toBe(`evt=harness-nudge-acted rule=R2 session=${KEY} acted=yes calls=1`);

    // Compaction clears searched repos so touching 1p-dev/arc code again fires R2.
    nudges.heard({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Compact conversation", kind: "think" });
    nudges.heard(call("gh pr diff 1265 -R 1p-dev/arc", "execute"));
    await nudges.atSeam();
    expect(sent.map((n) => n.rule)).toEqual(["R2", "R2"]);
    expect(sent[1]?.chatText).toContain("1p-dev/arc");
  });

  it("consults #1265 searchedRepos fallback in generation 0 and after a post-compaction search, never before searching after compaction", async () => {
    const readSearchedRepos = vi.fn(() => ["1p-dev/arc"]);
    const { nudges, sent, harness } = r2Engine({ readSearchedRepos });

    // Non-git calls never touch the fallback.
    nudges.heard(call("Read file"));
    nudges.heard(call("pnpm test", "execute"));
    await nudges.atSeam();
    expect(readSearchedRepos).not.toHaveBeenCalled();

    // Code-reading gh call on 1p-dev/arc triggers the fallback once in generation 0, absorbs 1p-dev/arc, and suppresses R2.
    nudges.heard(call("gh pr diff 1265 -R 1p-dev/arc", "execute"));
    expect(readSearchedRepos).not.toHaveBeenCalled();
    await nudges.atSeam();
    expect(readSearchedRepos).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);

    // Subsequent calls on 1p-dev/arc are already in the observer's set and don't call the fallback again.
    nudges.heard(call("git -C ~/dev/git/1p/arc/.worktrees/T-1212 diff", "execute"));
    await nudges.atSeam();
    expect(readSearchedRepos).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);

    // After compaction with NO search yet (or only named_sources), stale pre-compaction store is NOT read so R2 re-arms.
    nudges.heard({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Compact conversation", kind: "think" });
    nudges.heard({
      sessionUpdate: "tool_call",
      toolCallId: "ns1",
      title: harness.acp.memorySearchCall!.title,
      kind: "other",
      rawInput: { action: "named_sources" },
    });
    nudges.heard(call("gh pr diff 1265 -R 1p-dev/arc", "execute"));
    await nudges.atSeam();
    expect(readSearchedRepos).toHaveBeenCalledTimes(1);
    expect(sent.map((n) => n.rule)).toEqual(["R2"]);

    // After a second compaction followed by a plain or Fold-UUID context_search (no `repos` param), the fallback runs
    // once at the seam and prevents a false nudge for 1p-dev/arc while still nudging an unsearched repo.
    nudges.heard({ sessionUpdate: "tool_call", toolCallId: "c2", title: "Compact conversation", kind: "think" });
    nudges.heard({
      sessionUpdate: "tool_call",
      toolCallId: "s-plain",
      title: harness.acp.memorySearchCall!.title,
      kind: "other",
      rawInput: {
        query: "harness nudge",
        sources: ["fold-community://fold.example.com/00000000-0000-4000-8000-000000000001"],
      },
    });
    nudges.heard(call("gh pr diff 1265 -R 1p-dev/arc", "execute"));
    await nudges.atSeam();
    expect(readSearchedRepos).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);

    nudges.heard(call("git -C ~/repos/Acme.Orders.Coop diff", "execute"));
    await nudges.atSeam();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.chatText).toContain("Acme.Orders.Coop");
  });

  it("does not starve R1 or drift when R2 fires first", async () => {
    const { nudges, sent } = r2Engine({ harness: "claude", inArc: true });
    for (let i = 0; i < 199; i += 1) {
      nudges.heard(call("Read file"));
    }
    // Step 200 is a hunting git command in an unsearched repo: R2, R1, and drift are all due.
    nudges.heard(call("git -C ~/repos/Acme.Orders.Coop grep refund", "execute"));
    await nudges.atSeam();
    expect(sent.map((n) => n.rule)).toEqual(["R2"]);

    // Next seam: R2 has already nudged Acme.Orders.Coop, so R1 fires.
    nudges.heard(call("Read file"));
    await nudges.atSeam();
    expect(sent.map((n) => n.rule)).toEqual(["R2", "R1"]);

    // Next seam: R1 is on cool-down, so drift fires alone.
    nudges.heard(call("Read file"));
    await nudges.atSeam();
    expect(sent.map((n) => n.rule)).toEqual(["R2", "R1", "drift"]);
  });

  it("nudges several unsearched repos touched in a row with no call gap, and stops at 8 per job", async () => {
    const { nudges, sent } = r2Engine();
    const repos = [
      "Acme.Orders.Coop",
      "Acme.Shops.Coop",
      "Acme.Kit.Libraries",
      "Acme.Finder",
      "Acme.Local",
      "Acme.Base.Core",
      "Acme.Signals",
      "Acme.Common",
      "Acme.Status.Global",
    ];
    for (const repo of repos) {
      nudges.heard(call(`git -C ~/repos/${repo} diff`, "execute"));
      await nudges.atSeam();
    }
    expect(sent).toHaveLength(8);
    expect(sent.map((n) => n.rule)).toEqual(Array(8).fill("R2"));
    for (let i = 0; i < 8; i += 1) {
      expect(sent[i]?.chatText).toContain(repos[i]);
    }
    expect(sent.some((n) => n.chatText.includes("Acme.Status.Global"))).toBe(false);
  });

  it("stays silent in gen 0 on real worktree, git -C, gh -R, and PowerShell shapes after searching, and names canonical owner/name after compaction", async () => {
    const { nudges, sent } = r2Engine({ harness: "antigravity" });
    nudges.heard({ sessionUpdate: "usage_update", used: 513_827, size: 1_048_576 });
    nudges.heard({
      sessionUpdate: "tool_call",
      toolCallId: "agy-s1",
      title: "MCP Tool context_search",
      kind: "execute",
      rawInput: JSON.stringify({
        ServerName: "player-one",
        ToolName: "context_search",
        Arguments: {
          query: "cliproxy confirm and backend data",
          repos: ["1p-dev/arc", "Acme-Org/Acme.Shops.Coop", "Acme-Org/Acme.Finder"],
        },
      }),
    });

    // Real shapes from mai logs (agy-pc 914ec972/951eeb92 + agy-local bf684c53): zero nudges in gen 0.
    nudges.heard(
      call(
        'cd /home/operator/git/1p/arc/.worktrees/T-1212-cliproxy-confirm && git grep -n "cliproxy" runtime/src/',
        "execute",
      ),
    );
    nudges.heard(call("git -C ~/dev/git/1p/arc/.worktrees/T-1212-welcome-before-router-save diff", "execute"));
    nudges.heard(call("gh pr diff 1274 -R 1p-dev/arc", "execute"));
    nudges.heard(
      call(
        'git -C repos\\Acme.Shops.Coop show origin/main:docs/technical.md; git -C repos\\Acme.Finder grep -n "RequestLogging" origin/main -- src/',
        "execute",
      ),
    );
    await nudges.atSeam();
    expect(sent).toEqual([]);

    // Internal agy compaction (usage drop 513k -> 26k): R2 re-arms once per repo and names canonical owner/repo.
    nudges.heard({ sessionUpdate: "usage_update", used: 26_717, size: 1_048_576 });
    nudges.heard(
      call(
        'cd /home/operator/git/1p/arc/.worktrees/T-1212-cliproxy-confirm && git grep -n "cliproxy" runtime/src/',
        "execute",
      ),
    );
    await nudges.atSeam();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.chatText).toBe(
      "You're working in 1p-dev/arc but haven't searched its memory in this context. Search it first: context_search with repos: [\"1p-dev/arc\"].",
    );

    // Real PowerShell shape post-compaction: both bare repos resolve to canonical Acme-Org/<repo>.
    nudges.heard(
      call(
        "$repos = @('local-app','Acme.Shops.Coop','Acme.Finder')\nforeach ($r in $repos) { git -C \"repos\\$r\" rev-parse --short origin/main }\ngit -C repos\\Acme.Shops.Coop show origin/main:docs/technical.md\ngit -C repos\\Acme.Finder grep -n \"LogDebug\" origin/main -- src/",
        "execute",
      ),
    );
    await nudges.atSeam();
    await nudges.atSeam();
    expect(sent.map((n) => n.chatText)).toEqual([
      "You're working in 1p-dev/arc but haven't searched its memory in this context. Search it first: context_search with repos: [\"1p-dev/arc\"].",
      "You're working in Acme-Org/Acme.Shops.Coop but haven't searched its memory in this context. Search it first: context_search with repos: [\"Acme-Org/Acme.Shops.Coop\"].",
      "You're working in Acme-Org/Acme.Finder but haven't searched its memory in this context. Search it first: context_search with repos: [\"Acme-Org/Acme.Finder\"].",
    ]);
  });

  it("resolves bare worktree and PowerShell paths from connected repos off heard(), leaves ambiguous bare unresolved, and falls back on error", async () => {
    const readConnectedRepos = vi.fn(async () => [
      "1p-dev/arc",
      "Acme-Org/Acme.Shops.Coop",
      "1p-dev/fold",
      "other-org/fold",
    ]);
    const { nudges, sent } = r2Engine({ harness: "antigravity", readConnectedRepos });

    // Never called on heard().
    nudges.heard(call("git -C ~/dev/git/1p/arc/.worktrees/T-1212 diff", "execute"));
    nudges.heard(call("Push-Location C:\\repos\\Acme.Shops.Coop; git diff", "execute"));
    nudges.heard(call("git -C ~/repos/fold diff", "execute"));
    expect(readConnectedRepos).not.toHaveBeenCalled();

    // Seam 1..3: connected repos resolve unambiguous bare names (identity-only, never marks searched) and keep fold bare.
    await nudges.atSeam();
    await nudges.atSeam();
    await nudges.atSeam();
    expect(sent.map((n) => n.chatText)).toEqual([
      "You're working in 1p-dev/arc but haven't searched its memory in this context. Search it first: context_search with repos: [\"1p-dev/arc\"].",
      "You're working in Acme-Org/Acme.Shops.Coop but haven't searched its memory in this context. Search it first: context_search with repos: [\"Acme-Org/Acme.Shops.Coop\"].",
      "You're working in fold but haven't searched its memory in this context. Search it first: context_search with repos: [\"fold\"].",
    ]);

    // A failure reading connected repos falls back cleanly to bare-name behaviour without crashing.
    const failing = r2Engine({
      harness: "antigravity",
      readConnectedRepos: async () => {
        throw new Error("registry unavailable");
      },
    });
    failing.nudges.heard(call("git -C ~/dev/git/1p/arc/.worktrees/T-1212 diff", "execute"));
    await failing.nudges.atSeam();
    expect(failing.sent).toHaveLength(1);
    expect(failing.sent[0]?.chatText).toBe(
      "You're working in arc but haven't searched its memory in this context. Search it first: context_search with repos: [\"arc\"].",
    );
  });

  it("does not nudge on metadata commands or local-arc queue reads, and nudges on code reads/file reads in clones", async () => {
    const readConnectedRepos = vi.fn(async () => [
      "1p-dev/arc",
      "Acme-Org/Acme.Orders",
      "Acme-Org/Acme.Orders.Coop",
      "Acme-Org/local-platform",
    ]);
    const { nudges, sent } = r2Engine({ harness: "antigravity", readConnectedRepos });

    // Real 2c77b29d metadata sweep + local-arc queue show: zero nudges.
    nudges.heard(
      call(
        [
          "git -C repos\\local-arc fetch origin",
          "git -C repos\\local-arc show origin/main:example-division-0a1b2c3d4e5f/tasks/T-1212-example-queue.md > scratch\\T-1212.md",
          "gh pr list --repo Acme-Org/Acme.Orders.Coop --state open --limit 10",
          "gh pr list --repo Acme-Org/Acme.Orders --state open --limit 10",
        ].join("\n"),
        "execute",
      ),
    );
    nudges.heard(call("git -C repos\\local-platform fetch origin --quiet", "execute"));
    nudges.heard(call("git -C repos\\local-platform ls-tree -r --name-only origin/main", "execute"));
    nudges.heard(call("git -C repos\\local-platform status", "execute"));
    nudges.heard(call("git -C repos\\local-platform branch -a", "execute"));
    nudges.heard(call("git -C repos\\local-platform remote -v", "execute"));
    nudges.heard(call("git -C repos\\local-platform ls-remote origin", "execute"));
    await nudges.atSeam();
    expect(sent).toEqual([]);

    // Real 83730aab code read (git grep in local-platform) MUST nudge with canonical Acme-Org/local-platform.
    nudges.heard(
      call(
        'git -C repos\\local-platform grep -n "status\\|result\\|last" origin/main -- backup/local-backup.sh',
        "execute",
      ),
    );
    await nudges.atSeam();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.chatText).toBe(
      "You're working in Acme-Org/local-platform but haven't searched its memory in this context. Search it first: context_search with repos: [\"Acme-Org/local-platform\"].",
    );

    // Direct file read in a worktree (cat or ACP kind: "read") also nudges with canonical 1p-dev/arc.
    nudges.heard({
      sessionUpdate: "tool_call",
      toolCallId: "read-arc-1",
      title: "File ../../../git/1p/arc/.worktrees/T-1212/runtime/src/acp/harness-nudge/repo-signals.ts",
      kind: "read",
      rawInput: JSON.stringify({
        Path: "/home/operator/git/1p/arc/.worktrees/T-1212/runtime/src/acp/harness-nudge/repo-signals.ts",
      }),
    });
    await nudges.atSeam();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.chatText).toBe(
      "You're working in 1p-dev/arc but haven't searched its memory in this context. Search it first: context_search with repos: [\"1p-dev/arc\"].",
    );
  });

  it("nudges once with canonical owner/name on real bdeada9b PC clone-root grep and stays silent on metadata-only check (T-1213)", async () => {
    const readConnectedRepos = vi.fn(async () => ["1p-dev/arc", "example-org/sample-repo"]);
    const { nudges, sent } = r2Engine({ harness: "antigravity", readConnectedRepos });

    // Coder searched 1p-dev/arc at job start, but NOT example-org/sample-repo.
    nudges.heard({
      sessionUpdate: "tool_call",
      toolCallId: "s-arc",
      title: "MCP Tool context_search",
      kind: "execute",
      rawInput: JSON.stringify({
        ServerName: "player-one",
        ToolName: "context_search",
        Arguments: { query: "private-repo plan", repos: ["1p-dev/arc"] },
      }),
    });

    // Metadata-only existence check under .../git/1p/sample-repo fires nothing.
    nudges.heard({
      sessionUpdate: "tool_call",
      toolCallId: "meta-fe",
      title: "if [ -f ~/dev/git/1p/sample-repo/scripts/nas-cargo ]; then echo present; fi",
      kind: "execute",
      rawInput: JSON.stringify({
        CommandLine: "if [ -f ~/dev/git/1p/sample-repo/scripts/nas-cargo ]; then echo present; fi",
      }),
    });
    await nudges.atSeam();
    expect(sent).toEqual([]);

    // Exact bdeada9b L134 tool call (title truncated at 200 chars, full script in rawInput.CommandLine).
    const realCommand = [
      "WT=~/dev/git/1p/arc/.worktrees/T-5e1c0a7b3d92",
      'cd "$WT"',
      'echo "=== scripts/runners/ internal & external path refs ==="',
      "grep -rnE '(scripts/|ops/|lock\\.sh|hosts\\.conf|notify-result|remote-run|repo-name|battery|ARC_REPO|\\.local)' scripts/runners/ --exclude-dir=test",
      'echo "=== scripts/deploy/ internal & external path refs ==="',
      "grep -rnE '(scripts/|ops/|lock\\.sh|remote-hosts|deploy-profiles|\\.local|a2a-dev|build-on-host|front-door|backup-state|prune-config)' scripts/deploy/ --exclude-dir=test | head -n 80",
      'echo "=== sample-repo/scripts/nas-cargo refs (if present) ==="',
      "if [ -f ~/dev/git/1p/sample-repo/scripts/nas-cargo ]; then",
      "  grep -nE '(repos/1p|scripts/|lock\\.sh|hosts\\.conf|arc-build)' ~/dev/git/1p/sample-repo/scripts/nas-cargo || true",
      "else",
      '  echo "(not found at ~/dev/git/1p/sample-repo/scripts/nas-cargo)"',
      "fi",
    ].join("\n");
    nudges.heard({
      sessionUpdate: "tool_call",
      toolCallId: "call_12232746797530585643",
      title: realCommand.slice(0, 200),
      kind: "execute",
      rawInput: JSON.stringify({
        CommandLine: realCommand,
        WaitMsBeforeAsync: 10000,
      }),
    });
    await nudges.atSeam();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.rule).toBe("R2");
    expect(sent[0]?.chatText).toBe(
      "You're working in example-org/sample-repo but haven't searched its memory in this context. Search it first: context_search with repos: [\"example-org/sample-repo\"].",
    );

    // Subsequent read in .../git/1p/sample-repo in the same context generation does not re-fire R2.
    nudges.heard({
      sessionUpdate: "tool_call",
      toolCallId: "cat-fe-2",
      title: "cat ~/dev/git/1p/sample-repo/scripts/nas-cargo",
      kind: "execute",
      rawInput: JSON.stringify({ CommandLine: "cat ~/dev/git/1p/sample-repo/scripts/nas-cargo" }),
    });
    await nudges.atSeam();
    expect(sent).toHaveLength(1);
  });

  it("uses stored searchedRepos identity-only after compaction for a bare path without suppressing re-arming", async () => {
    const readSearchedRepos = vi.fn(() => ["1p-dev/arc"]);
    const { nudges, sent } = r2Engine({ harness: "antigravity", readSearchedRepos });
    // Simulate a restarted session that compacts before any search in the new generation.
    nudges.heard({ sessionUpdate: "usage_update", used: 400_000, size: 1_048_576 });
    nudges.heard({ sessionUpdate: "usage_update", used: 30_000, size: 1_048_576 });
    nudges.heard(call("git -C ~/dev/git/1p/arc/.worktrees/T-1212 diff", "execute"));
    await nudges.atSeam();
    expect(readSearchedRepos).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.chatText).toBe(
      "You're working in 1p-dev/arc but haven't searched its memory in this context. Search it first: context_search with repos: [\"1p-dev/arc\"].",
    );
  });

  it("caches connected repository names with a short TTL and never caches failures", async () => {
    let now = 1_000;
    let shouldFail = false;
    const rawRead = vi.fn(() => {
      if (shouldFail) {
        throw new Error("db locked");
      }
      return ["1p-dev/arc"];
    });
    const read = createCachedConnectedReposReader(rawRead, { ttlMs: 30_000, now: () => now });

    expect(await read()).toEqual(["1p-dev/arc"]);
    now += 15_000;
    expect(await read()).toEqual(["1p-dev/arc"]);
    expect(rawRead).toHaveBeenCalledTimes(1);

    // After TTL expires, refreshes; a failure is not cached so the next call recovers.
    now += 20_000;
    shouldFail = true;
    await expect(read()).rejects.toThrow("db locked");
    expect(rawRead).toHaveBeenCalledTimes(2);

    shouldFail = false;
    expect(await read()).toEqual(["1p-dev/arc"]);
    expect(rawRead).toHaveBeenCalledTimes(3);
  });
});
