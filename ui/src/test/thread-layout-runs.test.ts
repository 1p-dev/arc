/**
 * The messages between agents, by where they arrived (`lib/thread-layout/team-runs.ts`): each stretch of them with
 * nothing drawn between is a run, one chip on the footer row just above it, whatever turn the messages belong to.
 *
 * Frank, 25 Nov 2026, 10:06: "i wanted the icons of teammate chat to be independent of the turns and sit where they
 * revealed text, if one turn sends two messages but they have some narrative between them then the msg icon should show
 * 2 times, always revealing msgs below it".
 */
import { describe, expect, it } from "vitest";
import { buildThreadLayout, planOf, type LayoutContext, type LayoutRow, type RowPlan } from "@/lib/thread-layout";
import { card, ctx, EXCHANGE, harnessReport, noReply, operator, reply, stamp, stepsOnly, teammateStep, withAgentTimer, withNotice } from "./thread-layout-fixtures";

type Mode = LayoutContext["mode"];
const layOut = (rows: LayoutRow[], mode: Mode, extra: Partial<LayoutContext> = {}) => buildThreadLayout(rows, ctx(mode, extra));
/** Each chip, as `host: run id × count`, in thread order. */
const chips = (rows: LayoutRow[], mode: Mode, extra: Partial<LayoutContext> = {}) => {
  const layout = layOut(rows, mode, extra);
  return rows.flatMap((row) => {
    const chip = planOf(layout, row.id).chip;
    return chip ? [`${row.id}: ${chip.runId}×${chip.count}`] : [];
  });
};
/** Each line in the flow, as `card: run id × count`. */
const lines = (rows: LayoutRow[], mode: Mode) => {
  const layout = layOut(rows, mode);
  return rows.flatMap((row) => {
    const line = planOf(layout, row.id).line;
    return line ? [`${row.id}: ${line.runId}×${line.count}`] : [];
  });
};
const drawn = (plans: ReadonlyMap<string, RowPlan>, ids: string[]) => ids.map((id) => plans.get(id)?.draw ?? "row");

describe("show", () => {
  it("has no runs: every message between agents is its own card", () => {
    const layout = layOut(EXCHANGE, "show");
    expect(layout.runs).toEqual([]);
    for (const id of ["t1", "t2", "t3"]) expect(planOf(layout, id).draw).toBe("row");
    expect(chips(EXCHANGE, "show")).toEqual([]);
    expect(lines(EXCHANGE, "show")).toEqual([]);
  });
});

describe.each(["compact", "hide"] as const)("%s", (mode) => {
  it("counts the messages of a stretch once, however many replies with nothing to read sit between them", () => {
    const layout = layOut(EXCHANGE, mode);
    expect(layout.runs).toEqual([
      { runId: "t1", count: 3, agentIds: ["main", "researcher"], names: [], open: false, lineRowId: "t1" },
    ]);
    expect(chips(EXCHANGE, mode)).toEqual(["a1: t1×3"]);
  });

  it("stands the chip on the footer row just above the messages, not on the turn's last reply", () => {
    // The 25 Nov screenshot: the chip "9" stood under the last reply, far below where the messages came.
    const rows = [operator("u"), reply("a1"), card("t1", "outgoing"), card("t2"), reply("a2"), reply("a3")];
    expect(chips(rows, mode)).toEqual(["a1: t1×2"]);
  });

  it("draws a chip for each run, two where a reply with words stands between two runs of one turn", () => {
    const rows = [
      operator("u"),
      reply("a1"),
      card("t1", "outgoing"),
      stepsOnly("s1"),
      card("t2"),
      reply("a2"),
      card("t3", "outgoing"),
      noReply("q"),
      card("t4"),
      reply("a3"),
    ];
    expect(layOut(rows, mode).blocks.filter((block) => block.kind === "turn")).toHaveLength(1);
    expect(chips(rows, mode)).toEqual(["a1: t1×2", "a2: t3×2"]);
    expect(lines(rows, mode)).toEqual([]);
  });

  it("opens a run's messages, just below its chip, and no other run's", () => {
    const rows = [operator("u"), reply("a1"), card("t1", "outgoing"), card("t2"), reply("a2"), card("t3", "outgoing"), reply("a3")];
    const closed = layOut(rows, mode).plans;
    expect(drawn(closed, ["t1", "t2", "t3"])).toEqual(["none", "none", "none"]);
    const opened = layOut(rows, mode, { open: new Set(["t1"]) }).plans;
    expect(drawn(opened, ["t1", "t2", "t3"])).toEqual(["row", "row", "none"]);
    expect(opened.get("a1")?.chip).toMatchObject({ runId: "t1", open: true });
    expect(opened.get("a2")?.chip).toMatchObject({ runId: "t3", open: false });
    // Each opened message fades in, and nothing else.
    expect([...opened.entries()].filter(([, plan]) => plan.reveal).map(([id]) => id)).toEqual(["t1", "t2"]);
  });

  it("moves no usage between footers and no chip between rows as a run opens", () => {
    const closed = layOut(EXCHANGE, mode);
    const opened = layOut(EXCHANGE, mode, { open: new Set(["t1"]) });
    expect(opened.blocks).toEqual(closed.blocks);
    for (const id of ["s0", "a1", "s1", "s2", "a2"]) {
      const { chip: closedChip, ...closedPlan } = planOf(closed, id);
      const { chip: openedChip, ...openedPlan } = planOf(opened, id);
      expect(openedPlan).toEqual(closedPlan);
      expect(openedChip?.runId).toBe(closedChip?.runId);
    }
  });

  it("keeps a run's id as messages join it, and the open state with it", () => {
    const before = EXCHANGE.slice(0, 6);
    const open = new Set(["t1"]);
    expect(layOut(before, mode, { open }).runs[0]).toMatchObject({ runId: "t1", open: true, count: 2 });
    expect(layOut([...before, card("t9")], mode, { open }).runs[0]).toMatchObject({ runId: "t1", open: true, count: 3 });
  });

  it("stands the chip on the operator's own footer row for a run that comes right after their message", () => {
    const rows = [operator("u"), card("t1", "outgoing"), card("t2"), reply("a1")];
    expect(chips(rows, mode)).toEqual(["u: t1×2"]);
    // A reply with nothing to read before the run draws nothing, so the operator's row is still just above it.
    expect(chips([operator("u"), teammateStep("s1"), harnessReport("h1"), card("t1", "incoming", "writer"), reply("a1")], mode)).toEqual(["u: h1×2"]);
  });

  it("stands it on the last of the operator's messages that read as one", () => {
    const rows = [operator("u1"), operator("u2"), card("t1", "outgoing"), reply("a1")];
    expect(chips(rows, mode)).toEqual(["u2: t1×1"]);
  });

  it("stands it on a row of replies with nothing to read, where that row is just above the run", () => {
    // A notice ends what a reply's footer sums: the silent replies after it share one row owned by the first, and a run
    // after them stands on that row.
    const rows = [operator("u"), withNotice(reply("a1")), stepsOnly("s1"), withNotice(stepsOnly("s2")), card("t1", "outgoing"), reply("a2")];
    expect(chips(rows, mode)).toEqual(["s1: t1×1"]);
  });

  it("sums every team-chat card across a collapsed silent-turn run into one chip on the collapsed line", () => {
    const rows = [
      operator("u"),
      stepsOnly("s1"),
      card("t1", "outgoing"),
      withAgentTimer(card("t2", "incoming"), "Coder check", "agent"),
      stepsOnly("s2"),
      card("t3", "incoming"),
      stepsOnly("s3"),
      card("t4", "outgoing"),
    ];
    expect(chips(rows, mode)).toEqual(["s1: t1×4"]);
    expect(lines(rows, mode)).toEqual([]);
  });

  it("never stands it beside a reply still running: its footer's place holds its progress line", () => {
    // The live reply lands below the messages that came before it, so the chip is on the footer above them.
    const rows = [operator("u"), reply("a1"), card("t1", "outgoing"), card("t2"), reply("r", {}, { isRunning: true })];
    expect(chips(rows, mode)).toEqual(["a1: t1×2"]);
    expect(layOut(rows, mode).plans.get("r")?.chip).toBeUndefined();
    // A message drawn below the running reply has nothing to stand on: the line in the flow stands for it.
    const below = [operator("u"), reply("r", {}, { isRunning: true }), card("t1")];
    expect(chips(below, mode)).toEqual([]);
    expect(lines(below, mode)).toEqual(["t1: t1×1"]);
    // Nor beside one that is starting.
    const starting = [operator("u"), reply("a1"), card("t1", "outgoing"), stepsOnly("r", {}, { isRunning: true })];
    expect(chips(starting, mode)).toEqual(["a1: t1×1"]);
  });

  it("draws a line in the flow where no footer row stands above the run", () => {
    // The start of what is loaded.
    expect(lines([harnessReport("h1"), harnessReport("h2"), reply("a1")], mode)).toEqual(["h1: h1×2"]);
    // A row of the thread's own (a divider) between.
    const divider: LayoutRow = { id: "d", role: "system", content: "Switched model" };
    expect(lines([operator("u"), reply("a1"), divider, card("t1")], mode)).toEqual(["t1: t1×1"]);
    // A user row the thread draws as a card with no footer (a task event, a tools-loaded marker).
    const taskCard: LayoutRow = { ...operator("c"), hasFooter: false };
    expect(lines([operator("u"), reply("a1"), taskCard, card("t1")], mode)).toEqual(["t1: t1×1"]);
    expect(chips([operator("u"), reply("a1"), taskCard, card("t1")], mode)).toEqual([]);
  });

  it("joins the messages on both sides of a turn's end into one run where nothing is drawn between them", () => {
    // The answer to the agent's message, then a message nobody asked for, which starts a turn of its own.
    const rows = [
      stamp(operator("u"), 3),
      reply("a1"),
      card("t1", "outgoing"),
      stamp(card("t2", "incoming"), 4),
      stamp(card("t3", "incoming", "writer"), 9),
      reply("a2"),
    ];
    expect(layOut(rows, mode).blocks.filter((block) => block.kind === "turn")).toHaveLength(2);
    expect(chips(rows, mode)).toEqual(["a1: t1×3"]);
  });

  it("names the agents of a run, the chat's own first, and the harness that reported", () => {
    const rows = [operator("u"), teammateStep("s1"), harnessReport("h1"), card("t1", "incoming", "writer"), reply("a1")];
    expect(layOut(rows, mode).runs).toEqual([
      { runId: "h1", count: 2, agentIds: ["main", "writer"], names: ["Claude Code · e45"], open: false, lineRowId: "h1" },
    ]);
  });

  it("makes no run of the agent's own steps alone: a message to a teammate with no card is no exchange", () => {
    expect(layOut([operator("u"), teammateStep("s1"), reply("a1")], mode).runs).toEqual([]);
  });
});
