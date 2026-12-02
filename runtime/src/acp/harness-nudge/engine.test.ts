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
const { ACTED_WITHIN_CALLS, HarnessNudges } = await import("./engine.js");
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
