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
import { card, completion, completionEvent, completionText, ctx, EXCHANGE, harnessReport, noReply, operator, reply, stamp, stepsOnly, teammateStep, withAgentTimer, withNotice } from "./thread-layout-fixtures";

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

  it("draws a helper's finished task, in show and in a chat the setting does not apply to", () => {
    const rows = [operator("u"), reply("a1"), completion("c1"), stepsOnly("s1")];
    for (const layout of [layOut(rows, "show"), layOut(rows, "compact", { exempt: true })]) {
      expect(planOf(layout, "c1").draw).toBe("row");
      expect(planOf(layout, "a1").turn).toBeUndefined();
      expect(planOf(layout, "s1").draw).toBe("row");
    }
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

  it("folds a helper's finished task into the chip, counted and named like any other message", () => {
    const rows = [operator("u"), reply("a1"), completion("c1"), reply("a2")];
    const layout = layOut(rows, mode);
    expect(layout.runs).toEqual([
      { runId: "c1", count: 1, agentIds: ["main", "researcher"], names: [], open: false, lineRowId: "c1" },
    ]);
    expect(chips(rows, mode)).toEqual(["a1: c1×1"]);
    expect(drawn(layout.plans, ["a1", "c1", "a2"])).toEqual(["row", "none", "row"]);
    // It no longer ends the turn, and each reply with words keeps its own footer.
    const turns = layout.blocks.flatMap((block) => (block.kind === "turn" ? [block.footers.map((footer) => footer.pieceIds)] : []));
    expect(turns).toEqual([[["a1"], ["a2"]]]);
    expect(drawn(layOut(rows, mode, { open: new Set(["c1"]) }).plans, ["c1"])).toEqual(["row"]);
  });

  it("counts a finished task with the messages beside it, and folds the empty reply it woke", () => {
    const rows = [operator("u"), reply("a1"), card("t1", "outgoing"), completion("c1"), noReply("q"), completion("c2"), stepsOnly("s1")];
    const layout = layOut(rows, mode);
    expect(chips(rows, mode)).toEqual(["a1: t1×3"]);
    expect(planOf(layout, "a1").turn?.pieceIds).toEqual(["a1", "s1"]);
    expect(planOf(layout, "s1").draw).toBe("none");
  });

  it("starts a turn of its own for a finished task the runtime numbered so", () => {
    const rows = [stamp(operator("u"), 3), reply("a1"), stamp(completion("c1"), 4), reply("a2")];
    expect(layOut(rows, mode).blocks.filter((block) => block.kind === "turn")).toHaveLength(2);
    expect(chips(rows, mode)).toEqual(["a1: c1×1"]);
  });

  it("puts a line on a task that finishes while a reply is running, and its chip once that reply settles", () => {
    const rows = (isRunning: boolean) => [operator("u"), reply("a1", {}, { isRunning }), completion("c1")];
    expect(chips(rows(true), mode)).toEqual([]);
    expect(lines(rows(true), mode)).toEqual(["c1: c1×1"]);
    expect(chips(rows(false), mode)).toEqual(["a1: c1×1"]);
    expect(lines(rows(false), mode)).toEqual([]);
  });

  it("keeps a failed task and a person's pasted words in view, and folds nothing across them", () => {
    const failed = completion("f", completionText(completionEvent({ status: "failed: no answer" })));
    for (const row of [failed, completion("f", undefined, null)]) {
      const rows = [operator("u"), reply("a1"), completion("c1"), row, completion("c2"), reply("a2")];
      const layout = layOut(rows, mode);
      expect(planOf(layout, "f").draw).toBe("row");
      expect(chips(rows, mode)).toEqual(["a1: c1×1"]);
      expect(lines(rows, mode)).toEqual(["c2: c2×1"]);
    }
  });

  it("names the agents of a run, the chat's own first, and the harness that reported", () => {
    const rows = [operator("u"), teammateStep("s1"), harnessReport("h1"), card("t1", "incoming", "writer"), reply("a1")];
    expect(layOut(rows, mode).runs).toEqual([
      { runId: "h1", count: 2, agentIds: ["main", "writer"], names: ["Claude Code · e45"], open: false, lineRowId: "h1" },
    ]);
  });

  it("always draws a trusted contact's words, under their name, and never counts them in a run", () => {
    const words = card("c1");
    const custom = words.metadata?.custom ?? {};
    const teamChat = { ...(custom.teamChat as object), fromContact: { id: "contact_robin", name: "Robin Example" } };
    const person: LayoutRow = { ...words, metadata: { ...words.metadata, custom: { ...custom, teamChat } } };
    const rows = [operator("u"), reply("a1"), card("t1", "outgoing"), person, reply("a2"), card("t2")];
    const layout = layOut(rows, mode);
    expect(planOf(layout, "c1").draw).toBe("row");
    expect(layout.blocks).toContainEqual({ kind: "user", rowId: "c1", showName: true });
    expect(chips(rows, mode)).toEqual(["a1: t1×1", "a2: t2×1"]);
  });

  it("makes no run of the agent's own steps alone: a message to a teammate with no card is no exchange", () => {
    expect(layOut([operator("u"), teammateStep("s1"), reply("a1")], mode).runs).toEqual([]);
  });
});
