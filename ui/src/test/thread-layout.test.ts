/**
 * What the thread draws around an agent's messages, per mode (`lib/thread-layout`): plain rows in, blocks and
 * per-row plans out. The rows are the thread's converted rows, as small as the layout reads them. The footers and the
 * operator's own rows are pinned here; the runs of messages between agents and their chips in `thread-layout-runs.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { buildThreadLayout, MODE_RULES, planOf, SHOW_PLAN, type LayoutContext, type LayoutRow } from "@/lib/thread-layout";
import { card, ctx, EXCHANGE, harnessReport, noReply, operator, reply, stamp, stepsOnly, teammateStep, text, usage, withAgentTimer, withNotice, withPersonTimer, withSystemEntry } from "./thread-layout-fixtures";

const turns = (rows: LayoutRow[], mode: LayoutContext["mode"], extra: Partial<LayoutContext> = {}) =>
  buildThreadLayout(rows, ctx(mode, extra)).blocks.flatMap((block) => (block.kind === "turn" ? [block] : []));
/** What each row's footer sums, by the row that draws it, over the whole thread. */
const footers = (rows: LayoutRow[], mode: LayoutContext["mode"], extra: Partial<LayoutContext> = {}) =>
  Object.fromEntries(turns(rows, mode, extra).flatMap((turn) => turn.footers.map((footer) => [footer.rowId, footer.pieceIds])));
/** The rows that draw a footer, in order. */
const footerRows = (rows: LayoutRow[], mode: LayoutContext["mode"]) => {
  const layout = buildThreadLayout(rows, ctx(mode));
  return rows
    .filter((row) => row.role === "assistant" && planOf(layout, row.id).draw === "row" && planOf(layout, row.id).footer !== "none")
    .map((row) => row.id);
};

describe("show", () => {
  it("keeps every team-chat card and every name, while folding silent turns where nothing visible sits between them", () => {
    const layout = buildThreadLayout(EXCHANGE, ctx("show"));
    // s0 sits right before a1 with nothing visible between them, so s0 folds into a1; visible team cards t1..t3 keep s1, s2, a2 apart.
    expect(layout.blocks.map((block) => (block.kind === "turn" ? `turn:${block.id}` : `${block.kind}:${block.rowId}`))).toEqual([
      "user:u1",
      "turn:s0",
      "card:t1",
      "turn:s1",
      "card:t2",
      "turn:s2",
      "card:t3",
      "turn:a2",
    ]);
    expect(footers(EXCHANGE, "show")).toEqual({ a1: ["s0", "a1"], s1: ["s1"], s2: ["s2"], a2: ["a2"] });
    expect(layout.runs).toEqual([]);
    expect(planOf(layout, "s0")).toEqual({ draw: "none", footer: "none" });
    expect(planOf(layout, "a1")).toMatchObject({ draw: "row", footer: "turn", turn: { rowId: "a1", pieceIds: ["s0", "a1"] } });
    for (const id of ["u1", "t1", "s1", "t2", "s2", "t3", "a2"]) expect(planOf(layout, id)).toBe(SHOW_PLAN);
    expect(SHOW_PLAN).toEqual({ draw: "row", footer: "own" });
  });

  it("collapses consecutive silent turns and agent-set timers into one line in show mode too, while keeping person-set timers and replies with words", () => {
    const rows = [
      operator("u1"),
      stepsOnly("s1", { model: "sonnet-4.5", usage: usage(100, 50, 400, 1) }, { stepCount: 2, createdAt: 1000 }),
      withAgentTimer(stepsOnly("s2", { model: "opus-4.6", usage: usage(200, 80, 800, 2) }, { stepCount: 3, createdAt: 2000 }), "Coder check: repo search and seats", "agent", 2500),
      withSystemEntry(stepsOnly("s3", { model: "opus-4.6", usage: usage(300, 90, 900, 1) }, { stepCount: 4, createdAt: 3000 }), "wait-ended"),
      withPersonTimer(stepsOnly("s4", { model: "opus-4.6", usage: usage(400, 100, 1000, 1) }, { stepCount: 1, createdAt: 4000 }), "Remind me at 17:00"),
      reply("a1", { model: "opus-4.6", usage: usage(500, 120, 1200, 1) }, { stepCount: 2, createdAt: 5000 }),
      reply("a2", { model: "opus-4.6", usage: usage(600, 140, 1400, 1) }, { stepCount: 1, createdAt: 6000 }),
    ];
    expect(footers(rows, "show")).toEqual({ s1: ["s1", "s2", "s3", "s4"], a1: ["a1"], a2: ["a2"] });
    expect(footerRows(rows, "show")).toEqual(["s1", "a1", "a2"]);
    const plan = buildThreadLayout(rows, ctx("show")).plans.get("s1");
    expect(plan?.turn).toMatchObject({
      rowId: "s1",
      pieceIds: ["s1", "s2", "s3", "s4"],
      firstAt: 1000,
      lastAt: 4000,
      steps: 10,
      models: ["sonnet-4.5", "opus-4.6"],
      reminders: [{ id: "s-s2", label: "Coder check: repo search and seats", at: 2500, beforeRowId: "s3" }],
    });
  });

  it("is what an exempt chat gets, whatever its mode says", () => {
    for (const mode of ["compact", "hide"] as const) {
      const layout = buildThreadLayout(EXCHANGE, ctx(mode, { exempt: true }));
      expect(layout.mode).toBe("show");
      expect(layout.runs).toEqual([]);
      expect(layout.blocks.filter((block) => block.kind === "card")).toHaveLength(3);
      for (const id of ["t1", "t2", "t3"]) expect(planOf(layout, id)).toBe(SHOW_PLAN);
    }
  });

  it("merges nothing of the operator's: every message keeps its name, avatar and footer", () => {
    const layout = buildThreadLayout([operator("u1"), operator("u2"), reply("a1")], ctx("show"));
    expect(layout.plans.size).toBe(0);
  });
});

describe.each(["compact", "hide"] as const)("%s", (mode) => {
  it("folds the replies and the messages between agents of one turn into one block", () => {
    const layout = buildThreadLayout(EXCHANGE, ctx(mode));
    expect(layout.mode).toBe(mode);
    expect(layout.blocks.map((block) => block.kind)).toEqual(["user", "turn"]);
    const [, turn] = layout.blocks;
    if (turn.kind !== "turn") throw new Error("a turn");
    // The head piece's row id: a card that arrives later joins the same turn.
    expect(turn.id).toBe("s0");
    expect(turn.pieces.map((piece) => `${piece.kind}:${piece.rowId}`)).toEqual([
      "steps:s0",
      "body:a1",
      "team:t1",
      "steps:s1",
      "team:t2",
      "steps:s2",
      "team:t3",
      "body:a2",
    ]);
  });

  // Frank, 25 Nov 2026, 09:55: the empty cache lines were to aggregate where nothing was between them, not one status
  // line for all.
  it("draws a footer for each reply with something to read, never one for the whole turn", () => {
    expect(footerRows(EXCHANGE, mode)).toEqual(["a1", "a2"]);
    const layout = buildThreadLayout(EXCHANGE, ctx(mode));
    expect(planOf(layout, "a2")).toMatchObject({ draw: "row", footer: "own" });
    expect(planOf(layout, "a1")).toMatchObject({ draw: "row", footer: "turn", turn: { rowId: "a1" } });
  });

  it("folds a reply with nothing to read into the footer above it, else into the next reply that draws one", () => {
    // s0 has no footer above it in the turn and waits for a1; s1 and s2 join a1's footer, already on screen: the
    // messages between agents between them are folded behind a chip and draw nothing.
    expect(footers(EXCHANGE, mode)).toEqual({ a1: ["s0", "a1", "s1", "s2"], a2: ["a2"] });
  });

  it("never draws a reply with nothing to read as a row of its own while it has a footer to join", () => {
    const plans = buildThreadLayout(EXCHANGE, ctx(mode)).plans;
    for (const id of ["s0", "s1", "s2"]) expect(plans.get(id)).toEqual({ draw: "none", footer: "none" });
    // Open or not.
    const open = buildThreadLayout(EXCHANGE, ctx(mode, { open: new Set(["t1"]) })).plans;
    for (const id of ["s0", "s1", "s2"]) expect(open.get(id)?.draw).toBe("none");
  });

  it("puts the replies with nothing to read that have no footer to join on one row, drawn by the first of them", () => {
    // Quiet rows (a bare NO_REPLY) and folded messages between agents stand between nothing.
    // Owning by the first silent reply keeps all team-chat cards across the run below the collapsed line.
    const rows = [operator("u"), stepsOnly("s1"), noReply("q"), stepsOnly("s2"), card("t1", "outgoing"), stepsOnly("s3")];
    expect(footers(rows, mode)).toEqual({ s1: ["s1", "s2", "s3"] });
    const plans = buildThreadLayout(rows, ctx(mode)).plans;
    expect(plans.get("s1")).toMatchObject({ draw: "row", footer: "turn", chip: { runId: "t1", count: 1 } });
    for (const id of ["s2", "s3", "q"]) expect(plans.get(id)).toEqual({ draw: "none", footer: "none" });
  });

  it("does not fold across a notice drawn between two replies", () => {
    // The 25 Nov screenshot: a timer's wake between two replies.
    expect(footers([operator("u"), withNotice(reply("a1")), stepsOnly("s1"), reply("a2")], mode)).toEqual({ a1: ["a1"], a2: ["s1", "a2"] });
    expect(footers([operator("u"), withNotice(reply("a1")), stepsOnly("s1")], mode)).toEqual({ a1: ["a1"], s1: ["s1"] });
    // A notice after a reply with nothing to read ends its group too.
    expect(footers([operator("u"), withNotice(stepsOnly("s1")), stepsOnly("s2"), reply("a1")], mode)).toEqual({ s1: ["s1"], a1: ["s2", "a1"] });
  });

  // Frank, 24 Nov (item (a)): team messages landing between the replies broke the grouping. An incoming message nobody
  // asked for starts a turn of its own, and it is folded too, so nothing is drawn where the turns meet.
  it("folds across a message between agents that starts a new turn, both ways", () => {
    const back = [stamp(operator("u"), 1), reply("a1"), stepsOnly("s1"), stamp(card("t1"), 2), stepsOnly("s2"), reply("a2")];
    expect(turns(back, mode).map((turn) => turn.id)).toEqual(["a1", "t1"]);
    expect(footers(back, mode)).toEqual({ a1: ["a1", "s1", "s2"], a2: ["a2"] });
    expect(buildThreadLayout(back, ctx(mode)).plans.get("s2")).toEqual({ draw: "none", footer: "none" });
    // After a notice nothing folds back: the reply waits across the new turn for the next one with words.
    const forward = [stamp(operator("u"), 1), withNotice(reply("a1")), stepsOnly("s1"), stamp(card("t1"), 2), reply("a2")];
    expect(turns(forward, mode).map((turn) => turn.id)).toEqual(["a1", "t1"]);
    expect(footers(forward, mode)).toEqual({ a1: ["a1"], a2: ["s1", "a2"] });
    expect(footerRows(forward, mode)).toEqual(["a1", "a2"]);
  });

  // Frank, 25 Nov 11:28: under his message two footer rows stacked, "[chip 1] just now · 2 steps" and "just now · 1
  // step", with nothing he could see between: the folded message carried the team chat's guidance line to the agent,
  // which the chat draws nothing for, and the layout took it for a notice between them.
  it("folds across a notice the chat draws nothing for, and one footer stands for the two empty replies", () => {
    const rows = [operator("u"), stepsOnly("s1"), withSystemEntry(card("t1"), "team-chat-guidance"), stepsOnly("s2")];
    expect(footers(rows, mode)).toEqual({ s1: ["s1", "s2"] });
    expect(footerRows(rows, mode)).toEqual(["s1"]);
    // The chip stands on the collapsed silent-turn row just above the message it reveals.
    const plans = buildThreadLayout(rows, ctx(mode)).plans;
    expect(plans.get("s1")?.chip?.count).toBe(1);
    expect(plans.get("u")?.chip).toBeUndefined();
    // The same with the unseen entry on the empty reply itself, and with a surface's presence line (a deliberate hide).
    expect(footers([operator("u"), withSystemEntry(stepsOnly("s1"), "team-chat-guidance"), stepsOnly("s2")], mode)).toEqual({ s1: ["s1", "s2"] });
    const presence: LayoutRow = { ...stepsOnly("s1"), metadata: { custom: { timelineAfter: [{ id: "p", content: "", custom: { system: { type: "system-notice", data: { source: "surface" } } } }] } } };
    expect(footers([operator("u"), presence, stepsOnly("s2")], mode)).toEqual({ s1: ["s1", "s2"] });
  });

  it("still stops at a notice the chat draws (a person-set timer or a divider), while folding across agent-set timers and invisible entries", () => {
    expect(footers([operator("u"), reply("a1"), withPersonTimer(card("t1")), stepsOnly("s2")], mode)).toEqual({ a1: ["a1"], s2: ["s2"] });
    // A divider (a model switch) carries no system facts and is drawn.
    expect(footers([operator("u"), withNotice(reply("a1")), stepsOnly("s2")], mode)).toEqual({ a1: ["a1"], s2: ["s2"] });
    // An agent-set timer (explicit or missing setBy) and newer invisible entries do not break folding.
    expect(footers([operator("u"), stepsOnly("s1"), withAgentTimer(card("t1"), "Coder check", "agent"), stepsOnly("s2")], mode)).toEqual({ s1: ["s1", "s2"] });
    expect(footers([operator("u"), stepsOnly("s1"), withAgentTimer(card("t1"), "Coder check"), stepsOnly("s2")], mode)).toEqual({ s1: ["s1", "s2"] });
    for (const type of ["wait-ended", "session-end", "run-result", "open-wait", "worker-overload"]) {
      expect(footers([operator("u"), stepsOnly("s1"), withSystemEntry(card("t1"), type), stepsOnly("s2")], mode), type).toEqual({ s1: ["s1", "s2"] });
    }
    expect(footers([operator("u"), stepsOnly("s1"), withSystemEntry(card("t1"), "system-notice", "after", { source: "memory-reminder" }), stepsOnly("s2")], mode)).toEqual({ s1: ["s1", "s2"] });
  });

  // Frank, 14 Dec 16:59: 8 consecutive silent turns with 21 team-chat cards, 2 agent-set "Coder check" timers and
  // invisible runtime notices between them collapse into one line with one summed chip and expandable reminders,
  // while a person-set timer and a reply with words stay separate.
  it("collapses a frank-1659 silent-turn stack into one line with one summed chip and reminders", () => {
    const cards = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => card(`${prefix}-${i + 1}`, "incoming"));
    const c1 = cards("c1", 5);
    c1[4] = withAgentTimer(c1[4], "Coder check: repo search and seats", "agent", 1200);
    const c2 = [withSystemEntry(card("c2-1", "incoming"), "wait-ended")];
    const c3 = cards("c3", 2);
    c3[1] = withSystemEntry(c3[1], "session-end");
    const c4 = cards("c4", 7);
    c4[6] = withSystemEntry(c4[6], "run-result");
    const c5 = cards("c5", 4);
    c5[3] = withSystemEntry(c5[3], "wait-ended");
    const c6 = cards("c6", 2);
    c6[1] = withPersonTimer(c6[1], "Reminder: check the release notes at 17:00");
    const rows: LayoutRow[] = [
      operator("u1"),
      stepsOnly("s1", { model: "opus-4.6", usage: usage(9500, 4400, 940000, 6) }, { stepCount: 12, createdAt: 1000 }),
      ...c1,
      stepsOnly("s2", { model: "opus-4.6", usage: usage(3900, 1900, 390000, 4) }, { stepCount: 8, createdAt: 2000 }),
      ...c2,
      stepsOnly("s3", { model: "opus-4.6", usage: usage(493, 461, 49000, 1) }, { stepCount: 2, createdAt: 3000 }),
      ...c3,
      stepsOnly("s4", { model: "opus-4.6", usage: usage(1300, 1300, 130000, 2) }, { stepCount: 4, createdAt: 4000 }),
      ...c4,
      stepsOnly("s5", { model: "opus-4.6", usage: usage(3900, 3200, 390000, 5) }, { stepCount: 11, createdAt: 5000 }),
      ...c5,
      withAgentTimer(stepsOnly("s6", { model: "opus-4.6", usage: usage(4200, 2900, 420000, 4) }, { stepCount: 7, createdAt: 6000 }), "Coder check: repo search and seats", undefined, 6500),
      withSystemEntry(stepsOnly("s7", { model: "opus-4.6", usage: usage(2300, 682, 230000, 2) }, { stepCount: 4, createdAt: 7000 }), "session-end"),
      stepsOnly("s8", { model: "opus-4.6", usage: usage(286, 233, 28600, 1) }, { stepCount: 1, createdAt: 8000 }),
      ...c6,
      reply("a9", { model: "opus-4.6", usage: usage(640, 180, 64000, 1) }, { stepCount: 2, createdAt: 9000 }),
    ];
    const layout = buildThreadLayout(rows, ctx(mode));
    expect(footerRows(rows, mode)).toEqual(["s1", "a9"]);
    expect(footers(rows, mode)).toEqual({ s1: ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"], a9: ["a9"] });
    const collapsed = planOf(layout, "s1");
    expect(collapsed.chip).toMatchObject({ runId: "c1-1", count: 21 });
    expect(collapsed.turn).toMatchObject({
      rowId: "s1",
      firstAt: 1000,
      lastAt: 8000,
      steps: 49,
      models: ["opus-4.6"],
      usage: { input: 25879, output: 15076, calls: 25 },
      reminders: [
        { id: "s-c1-5", label: "Coder check: repo search and seats", at: 1200, beforeRowId: "s2" },
        { id: "s-s6", label: "Coder check: repo search and seats", at: 6500, beforeRowId: "s7" },
      ],
    });
    expect(planOf(layout, "a9")).toMatchObject({ draw: "row", footer: "own" });
    expect(planOf(layout, "a9").reminders).toBeUndefined();
    expect(planOf(layout, "u1").chip).toBeUndefined();
  });

  it("collects agent reminders from standalone system rows, ordered timelines, single replies, and trailing wakes", () => {
    // Standalone role:"system" agent timer at top of loaded window classifies as quiet and attaches to the reply it woke.
    const standalone: LayoutRow = {
      id: "sys-t1",
      role: "system",
      content: "internal",
      createdAt: 500,
      metadata: { custom: { system: { type: "timer-callback", data: { setBy: "agent", uiMessage: "Top check" } } } },
    };
    const topLayout = buildThreadLayout([standalone, stepsOnly("s1", {}, { createdAt: 600 })], ctx(mode));
    expect(planOf(topLayout, "s1")).toMatchObject({
      draw: "row",
      footer: "own",
      reminders: [{ id: "sys-t1", label: "Top check", at: 500, beforeRowId: "s1" }],
    });

    // Ordered timelineAfter: [personTimer, agentTimer] cuts before agentTimer so agentTimer wakes s1, not a1.
    const ordered: LayoutRow = {
      ...reply("a1"),
      metadata: {
        custom: {
          timelineAfter: [
            { id: "p1", content: "", custom: { system: { type: "timer-callback", data: { setBy: "person", uiMessage: "Human reminder" } } } },
            { id: "ag1", content: "", createdAt: 700, custom: { system: { type: "timer-callback", data: { setBy: "agent", uiMessage: "Agent follow-up" } } } },
          ],
        },
      },
    };
    const orderedLayout = buildThreadLayout([operator("u"), ordered, stepsOnly("s1")], ctx(mode));
    expect(planOf(orderedLayout, "a1").reminders).toBeUndefined();
    expect(planOf(orderedLayout, "s1").reminders).toEqual([{ id: "ag1", label: "Agent follow-up", at: 700, beforeRowId: "s1" }]);

    // Trailing agent timer after the last silent turn attaches without a beforeRowId.
    const trailingLayout = buildThreadLayout([operator("u"), withAgentTimer(stepsOnly("s1"), "Trailing check", "agent", 900)], ctx(mode));
    expect(planOf(trailingLayout, "s1").reminders).toEqual([{ id: "s-s1", label: "Trailing check", at: 900 }]);
  });

  it("does not fold across the operator's words, a user row from anyone else, or another author's reply", () => {
    expect(footers([operator("u"), reply("a1"), operator("u2"), stepsOnly("s1")], mode)).toEqual({ a1: ["a1"], s1: ["s1"] });
    const peer: LayoutRow = { id: "p", role: "user", content: text("from a peer"), metadata: { custom: { interSession: { sourceSessionKey: "agent:other:main" } } } };
    expect(footers([operator("u"), reply("a1"), peer, stepsOnly("s1")], mode)).toEqual({ a1: ["a1"], s1: ["s1"] });
    const other = reply("o1", { agentId: "writer" });
    expect(footers([operator("u"), stepsOnly("s1", { agentId: "main" }), other, stepsOnly("s2", { agentId: "main" })], mode)).toEqual({ s1: ["s1"], o1: ["o1"], s2: ["s2"] });
    // A coding harness's report is a message between agents: folded, it is not in the way.
    expect(footers([operator("u"), reply("a1"), harnessReport("h1"), stepsOnly("s1")], mode)).toEqual({ a1: ["a1", "s1"] });
  });

  it("keeps every reply with words apart, whatever is between them", () => {
    // Four replies of the screenshot, with traffic and a notice between: four footers.
    const rows = [
      operator("u"),
      withNotice(reply("a1")),
      reply("a2"),
      stepsOnly("s1"),
      card("t1", "outgoing"),
      card("t2", "incoming"),
      reply("a3"),
      card("t3", "outgoing"),
      card("t4", "incoming"),
      noReply("q"),
      reply("a4"),
    ];
    expect(footerRows(rows, mode)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(footers(rows, mode)).toEqual({ a1: ["a1"], a2: ["a2", "s1"], a3: ["a3"], a4: ["a4"] });
  });

  it("sums a footer's steps, models and usage the way a merged reply sums them, and names the drawing reply's time", () => {
    const rows = [
      operator("u"),
      reply("a1", { model: "opus-4.6", usage: usage(1000, 100, 4000, 3), usageAccounting: { version: 1, epoch: 0, sinceCompaction: { input: 1, output: 1, cacheRead: 1, cacheWrite: 0 } } }, { stepCount: 2, createdAt: 100 }),
      card("t1", "outgoing"),
      stepsOnly("s", { model: "sonnet-4.5", usage: usage(200, 50, 800), usageAccounting: { version: 1, epoch: 0, sinceCompaction: { input: 9, output: 9, cacheRead: 9, cacheWrite: 0 } } }, { stepCount: 3, createdAt: 300 }),
    ];
    const [turn] = turns(rows, mode);
    expect(turn.footers).toHaveLength(1);
    const [footer] = turn.footers;
    // The footer stands under a1, so it names a1's time and a1's model last.
    expect(footer).toMatchObject({ rowId: "a1", pieceIds: ["a1", "s"], steps: 5, at: 100, models: ["sonnet-4.5", "opus-4.6"] });
    expect(footer.usage).toMatchObject({ input: 1200, output: 150, cacheRead: 4800, calls: 4 });
    // The running total is cumulative in each reply: the newest wins.
    expect(footer.usageAccounting?.sinceCompaction.input).toBe(9);
  });

  it("names one model where the folded replies agree, and none the runtime wrote as a placeholder", () => {
    expect(turns([reply("a1", { model: "opus-4.6" }), stepsOnly("s1", { model: "opus-4.6" })], mode)[0].footers[0].models).toEqual(["opus-4.6"]);
    expect(turns([reply("a1", { model: "opus-4.6" }), stepsOnly("s1", { provider: "player-one", model: "acp-runtime" })], mode)[0].footers[0].models).toEqual(["opus-4.6"]);
  });

  it("keeps a reply that is still running on screen, and folds into it the replies waiting before it", () => {
    // The running reply has only steps so far: its progress line is what the operator watches. s1 has no footer above it
    // and waits for it, so no row of s1's own appears now and goes again once the reply has words.
    const rows = [operator("u"), stepsOnly("s1"), card("t1", "outgoing"), stepsOnly("r", {}, { isRunning: true })];
    const plans = buildThreadLayout(rows, ctx(mode)).plans;
    expect(plans.get("s1")).toEqual({ draw: "none", footer: "none" });
    expect(plans.get("r")).toMatchObject({ draw: "row", footer: "turn" });
    expect(footers(rows, mode)).toEqual({ r: ["s1", "r"] });
    // With words, the same reply draws the same footer.
    const talking = [...rows.slice(0, 3), reply("r", {}, { isRunning: true })];
    expect(footers(talking, mode)).toEqual({ r: ["s1", "r"] });
      // Settled with nothing to read and nothing above to join, the two share one row, where the first stands.
      expect(footers([...rows.slice(0, 3), stepsOnly("r")], mode)).toEqual({ s1: ["s1", "r"] });
  });

  it("folds a reply that ended with nothing to read into the footer above it", () => {
    const running = [operator("u"), reply("a1"), card("t1", "outgoing"), stepsOnly("r", {}, { isRunning: true })];
    expect(footers(running, mode)).toEqual({ a1: ["a1"], r: ["r"] });
    const settled = [...running.slice(0, 3), stepsOnly("r")];
    expect(footers(settled, mode)).toEqual({ a1: ["a1", "r"] });
    expect(buildThreadLayout(settled, ctx(mode)).plans.get("r")).toEqual({ draw: "none", footer: "none" });
  });

  it("folds nothing into a reply while it is running: its footer is not on screen yet", () => {
    const rows = [operator("u"), reply("a1", {}, { isRunning: true }), stepsOnly("s1")];
    expect(footers(rows, mode)).toEqual({ a1: ["a1"], s1: ["s1"] });
  });

  it("leaves a turn of one reply with its own footer, as it was", () => {
    const rows = [operator("u"), reply("a1", { usage: usage(10, 5) })];
    // The chat's own agent's name is left out in compact and hide (D-f4ec315b9104).
    expect(buildThreadLayout(rows, ctx(mode)).plans.get("a1")).toEqual({ draw: "row", footer: "own", showName: false });
  });

  it("ends a turn at the operator's message, a steer in the middle of a reply included", () => {
    const rows = [
      operator("u1"),
      reply("a1", { usage: usage(100, 10) }),
      stepsOnly("s1"),
      operator("steer", "no, the other one"),
      stepsOnly("s2"),
      reply("a2", { usage: usage(200, 20) }),
    ];
    const layout = buildThreadLayout(rows, ctx(mode));
    expect(layout.blocks.map((block) => block.kind)).toEqual(["user", "turn", "user", "turn"]);
    // Nothing folds across the operator's message.
    expect(footers(rows, mode)).toEqual({ a1: ["a1", "s1"], a2: ["s2", "a2"] });
  });

  it("puts the live reply (no seq yet) and a team-chat preview (no seq) into the turn by position", () => {
    const rows = [
      operator("u1"),
      reply("a1", { usage: usage(100, 10) }),
      card("live-team-chat:call-9:0", "outgoing"),
      reply("__optimistic__7f3", { liveTail: true, usage: usage(40, 5) }, { isRunning: true }),
    ];
    const [turn] = turns(rows, mode);
    expect(turn.pieces.map((piece) => `${piece.kind}:${piece.rowId}`)).toEqual([
      "body:a1",
      "team:live-team-chat:call-9:0",
      "body:__optimistic__7f3",
    ]);
    expect(footers(rows, mode)).toEqual({ a1: ["a1"], __optimistic__7f3: ["__optimistic__7f3"] });
  });

  it("draws a duplicated tail as the replies it holds: the layout dedupes nothing", () => {
    // The sync layer drew the same reply twice (the overlay and the durable row): one turn, a piece more.
    const rows = [operator("u1"), reply("a1"), reply("__optimistic__dup", { liveTail: true })];
    const layout = buildThreadLayout(rows, ctx(mode));
    expect(layout.blocks.map((block) => block.kind)).toEqual(["user", "turn"]);
    expect(footers(rows, mode)).toEqual({ a1: ["a1"], __optimistic__dup: ["__optimistic__dup"] });
  });

  it("does not join replies of different authors", () => {
    const rows = [operator("u"), reply("a1", { agentId: "main" }), reply("a2", { agentId: "writer" })];
    expect(turns(rows, mode).map((turn) => turn.id)).toEqual(["a1", "a2"]);
    // Nor fold one's steps into the other's footer.
    expect(footers([operator("u"), reply("a1", { agentId: "main" }), stepsOnly("s", { agentId: "writer" })], mode)).toEqual({ a1: ["a1"], s: ["s"] });
  });

  it("keeps apart what the reply merge keeps apart: a failed attempt, an imported reply, a scheduled post, a voice line", () => {
    const apart = [
      reply("f", { failedAttempt: { reason: "error" } }),
      reply("i", { importedFrom: { source: "chatgpt" } }),
      reply("s", { scheduledTask: { jobId: "j", jobName: "n", status: "ok" } }),
      reply("v", { remoteLiveVoice: { speaker: "voice-model", provider: "openai" } }),
    ];
    for (const row of apart) {
      expect(turns([reply("a1"), row, reply("a2")], mode).map((turn) => turn.id)).toEqual(["a1", row.id, "a2"]);
    }
    expect(turns([reply("i1", { importedFrom: { source: "chatgpt" } }), reply("i2", { importedFrom: { source: "chatgpt" } })], mode)).toHaveLength(1);
  });

  it("joins replies by position: the runtime stamps no turn on a reply", () => {
    expect(turns([stamp(operator("u"), 3), reply("a1"), reply("a2")], mode)).toHaveLength(1);
    expect(turns([reply("a1"), reply("a2")], mode)).toHaveLength(1);
    expect(turns([stamp(operator("u1"), 3), reply("a1"), stamp(operator("u2"), 4), reply("a2")], mode)).toHaveLength(2);
  });

  describe("the stamped turn: the operator's row and the incoming cards carry it, replies do not", () => {
    const ids = (rows: LayoutRow[]) =>
      turns(rows, mode).map((turn) => turn.pieces.filter((piece) => piece.kind === "body" || piece.kind === "steps").map((piece) => piece.rowId));
    const ask = (id = "u1", turnNo = 3) => stamp(operator(id), turnNo);
    const incoming = (id: string, turnNo: number, other = "researcher") => stamp(card(id, "incoming", other), turnNo);

    it("does not let a message nobody asked for join the turn that ended before it", () => {
      // A teammate writes unasked, an hour after the answer, and the agent replies in a turn of its own.
      const rows = [ask(), reply("a1"), incoming("t1", 9), reply("a2")];
      expect(ids(rows)).toEqual([["a1"], ["a2"]]);
      const layout = buildThreadLayout(rows, ctx(mode));
      expect(planOf(layout, "a1").footer).toBe("own");
      expect(planOf(layout, "a2").footer).toBe("own");
    });

    // The turn splits, but the message that splits it is folded behind a chip: nothing is drawn between the turns, so
    // a silent wake of the new turn joins the footer just above the message rather than standing as a row of its own.
    it("splits the turn at the message, and folds the new turn's reply with nothing to read into the footer above it", () => {
      const rows = [ask(), reply("a1"), incoming("t1", 9), stepsOnly("s2"), reply("a2")];
      expect(turns(rows, mode).map((turn) => turn.id)).toEqual(["a1", "t1"]);
      expect(footers(rows, mode)).toEqual({ a1: ["a1", "s2"], a2: ["a2"] });
    });

    it("starts the new turn at the card, with the card in it", () => {
      const [first, second] = turns([ask(), reply("a1"), incoming("t1", 9), reply("a2")], mode);
      expect(first.pieces.map((piece) => piece.rowId)).toEqual(["a1"]);
      expect(second.pieces.map((piece) => piece.rowId)).toEqual(["t1", "a2"]);
    });

    it("splits at a message nobody asked for across a row drawn as nothing", () => {
      expect(ids([ask(), reply("a1"), noReply("q"), incoming("t1", 9), reply("a2")])).toEqual([["a1"], ["a2"]]);
    });

    it("splits at a harness's report nobody asked for, and at the next one after it", () => {
      const report = (id: string, turnNo: number) => stamp(harnessReport(id), turnNo);
      expect(ids([ask(), reply("a1"), report("h1", 9), reply("a2"), report("h2", 12), reply("a3")])).toEqual([["a1"], ["a2"], ["a3"]]);
    });

    it("keeps the reply to a message the agent asked for in the turn, though the card is numbered as a turn of its own", () => {
      const rows = [ask(), reply("a1"), card("t1", "outgoing"), incoming("t2", 4), reply("a2"), card("t3", "outgoing"), incoming("t4", 5), reply("a3")];
      expect(ids(rows)).toEqual([["a1", "a2", "a3"]]);
    });

    it("keeps it where the agent only loaded a tool before the answer came", () => {
      const rows = [ask(), reply("a1"), card("t1", "outgoing"), stepsOnly("s2"), incoming("t2", 4), reply("a3")];
      expect(ids(rows)).toEqual([["a1", "s2", "a3"]]);
    });

    it("keeps it where the agent's own reply only messaged a teammate", () => {
      expect(ids([ask(), reply("a1"), teammateStep("s1"), incoming("t1", 4), reply("a2")])).toEqual([["a1", "s1", "a2"]]);
    });

    it("keeps it where a message to a teammate is both a reply that only sent it and the card of it", () => {
      const rows = [ask(), reply("a1"), teammateStep("s1"), card("t1", "outgoing"), incoming("t2", 4), reply("a2")];
      expect(ids(rows)).toEqual([["a1", "s1", "a2"]]);
      // The one answer settles the one message: a second message that nobody asked for is a turn of its own.
      expect(ids([...rows, incoming("t3", 9), reply("a3")])).toEqual([["a1", "s1", "a2"], ["a3"]]);
    });

    it("splits at a second message the teammate sends after the first was answered", () => {
      const rows = [ask(), reply("a1"), card("t1", "outgoing"), incoming("t2", 4), reply("a2"), incoming("t3", 5), reply("a3")];
      expect(ids(rows)).toEqual([["a1", "a2"], ["a3"]]);
    });

    it("keeps a fan-out in one turn: two teammates asked in one turn, the answers apart", () => {
      // Sent as two messages and recorded as two cards.
      const cards = [ask(), reply("a1"), card("t1", "outgoing", "x"), card("t2", "outgoing", "y"), incoming("t3", 4, "x"), reply("a2"), incoming("t4", 5, "y"), reply("a3")];
      expect(ids(cards)).toEqual([["a1", "a2", "a3"]]);
      // Sent by two replies that only did that.
      const steps = [ask(), teammateStep("s1"), teammateStep("s2"), incoming("t3", 4, "x"), reply("a2"), incoming("t4", 5, "y"), reply("a3")];
      expect(ids(steps)).toEqual([["s1", "s2", "a2", "a3"]]);
      // A third message, which nobody asked for, is still a turn of its own.
      expect(ids([...cards, incoming("t5", 9, "z"), reply("a4")])).toEqual([["a1", "a2", "a3"], ["a4"]]);
    });

    it("joins by position where the operator's row has no turn yet (the message just sent)", () => {
      expect(ids([operator("u"), reply("a1"), incoming("t1", 9), reply("a2")])).toEqual([["a1", "a2"]]);
    });

    it("opens a turn with the operator's row after a steer, not the one before it", () => {
      const rows = [ask("u1", 3), reply("a1"), stamp(operator("steer"), 4), reply("a2"), incoming("t1", 9), reply("a3")];
      expect(ids(rows)).toEqual([["a1"], ["a2"], ["a3"]]);
    });

    it("opens a turn with a message nobody asked for that comes with no operator's row before it", () => {
      expect(ids([incoming("t1", 9), reply("a1"), incoming("t2", 10), reply("a2")])).toEqual([["a1"], ["a2"]]);
      expect(ids([incoming("t1", 9), reply("a1"), reply("a2")])).toEqual([["a1", "a2"]]);
    });
  });

  it("ends a turn at a row that is not part of the conversation, and a quiet row never starts one", () => {
    const notice: LayoutRow = { id: "n", role: "system", content: "notice" };
    const rows = [reply("a1"), notice, reply("a2"), noReply("q")];
    const layout = buildThreadLayout(rows, ctx(mode));
    expect(layout.blocks.map((block) => block.kind)).toEqual(["turn", "other", "turn"]);
    // A row drawn as nothing draws nothing.
    expect(layout.plans.get("q")).toEqual({ draw: "none", footer: "none" });
    const lone = buildThreadLayout([operator("u"), noReply("q1"), reply("a1")], ctx(mode));
    expect(lone.blocks.map((block) => block.kind)).toEqual(["user", "other", "turn"]);
  });

  it("is a pure function of its rows", () => {
    const first = buildThreadLayout(EXCHANGE, ctx(mode));
    const again = buildThreadLayout(EXCHANGE, ctx(mode));
    expect(again.blocks).toEqual(first.blocks);
    expect(again.runs).toEqual(first.runs);
    expect([...again.plans]).toEqual([...first.plans]);
  });
});

// Frank, 24 Nov 2026, 12:15: "messages that follow each other from the same sender should merge. The name and avatar
// show only on the first, the 'just now' footer only on the last, with tighter spacing."
describe.each(["compact", "hide"] as const)("the operator's messages that follow each other, in %s", (mode) => {
  it("read as one: the footer under the last only, the later ones without a name or avatar", () => {
    const layout = buildThreadLayout([operator("u1"), operator("u2"), operator("u3"), reply("a1")], ctx(mode));
    expect(planOf(layout, "u1")).toMatchObject({ footer: "none" });
    expect(planOf(layout, "u1").continues).toBeUndefined();
    expect(planOf(layout, "u2")).toMatchObject({ footer: "none", continues: true, showName: false });
    expect(planOf(layout, "u3")).toMatchObject({ footer: "own", continues: true, showName: false });
  });

  it("leaves the operator's name out on the first bubble too even when a teammate takes part", () => {
    const layout = buildThreadLayout([operator("u1"), operator("u2"), reply("a1"), card("t1", "incoming")], ctx(mode));
    expect(planOf(layout, "u1")).toMatchObject({ footer: "none", showName: false });
    expect(planOf(layout, "u1").continues).toBeUndefined();
    expect(planOf(layout, "u2")).toMatchObject({ footer: "own", continues: true, showName: false });
  });

  it("stay apart with a notice between them, a reply between them, or a row from anyone else", () => {
    const noticed: LayoutRow = { ...operator("u1"), metadata: { custom: { timelineAfter: [{ id: "n", content: "Timer" }] } } };
    expect(planOf(buildThreadLayout([noticed, operator("u2")], ctx(mode)), "u2").continues).toBeUndefined();
    const before: LayoutRow = { ...operator("u2"), metadata: { custom: { timelineBefore: [{ id: "n", content: "Timer" }] } } };
    expect(planOf(buildThreadLayout([operator("u1"), before], ctx(mode)), "u2").continues).toBeUndefined();
    expect(planOf(buildThreadLayout([operator("u1"), reply("a1"), operator("u2")], ctx(mode)), "u2").continues).toBeUndefined();
    // A row the thread draws as a card of its own (a task card, a tools-loaded marker) is no bubble of the operator's.
    const card: LayoutRow = { ...operator("c"), hasFooter: false };
    const layout = buildThreadLayout([operator("u1"), card, operator("u2")], ctx(mode));
    expect(planOf(layout, "u1").footer).toBe("own");
    expect(planOf(layout, "u2").continues).toBeUndefined();
    const caller: LayoutRow = { id: "x", role: "user", content: text("hello"), metadata: { custom: { caller: { label: "Caller" } } } };
    expect(planOf(buildThreadLayout([operator("u1"), caller], ctx(mode)), "x").continues).toBeUndefined();
  });
});

describe("the modes are rows of one table", () => {
  it("says what each draws for the messages between agents, for names and for the operator's messages", () => {
    expect(MODE_RULES.show).toEqual({ aggregate: true, teamPieces: "card", tally: "none", quietTally: false, hideObviousNames: false, mergeSender: false });
    expect(MODE_RULES.compact).toEqual({ aggregate: true, teamPieces: "fold", tally: "chip", quietTally: false, hideObviousNames: true, mergeSender: true });
    // Hide keeps the chip, muted: an answer never comes from nowhere.
    expect(MODE_RULES.hide).toEqual({ aggregate: true, teamPieces: "fold", tally: "chip", quietTally: true, hideObviousNames: true, mergeSender: true });
  });

  it("lays compact and hide out alike", () => {
    expect(buildThreadLayout(EXCHANGE, ctx("hide")).blocks).toEqual(buildThreadLayout(EXCHANGE, ctx("compact")).blocks);
    expect(buildThreadLayout(EXCHANGE, ctx("hide")).runs).toEqual(buildThreadLayout(EXCHANGE, ctx("compact")).runs);
  });
});

// D-f4ec315b9104 (Frank, 24 Nov 12:36): in compact (and hide), the operator's name and the chat's own agent's name are
// never shown, whoever else takes part; only other agents' and other participants' names show, on their own messages.
// Show mode is unchanged.
describe.each(["compact", "hide"] as const)("names in %s", (mode) => {
  const SOLO = [operator("u1"), reply("a1"), reply("a2"), operator("u2", "and?"), reply("a3")];
  const named = (rows: LayoutRow[], extra: Partial<LayoutContext> = {}) => {
    const layout = buildThreadLayout(rows, ctx(mode, extra));
    return Object.fromEntries(rows.map((row) => [row.id, planOf(layout, row.id).showName !== false]));
  };

  it("leaves out the operator's name and the chat's own agent's in a solo chat", () => {
    expect(named(SOLO)).toEqual({ u1: false, a1: false, a2: false, u2: false, a3: false });
    const layout = buildThreadLayout(SOLO, ctx(mode));
    expect(layout.blocks.map((block) => block.kind === "turn" ? block.showName : block.kind === "user" ? block.showName : null)).toEqual([false, false, false, false]);
  });

  it("keeps every name in show and in exempt chats", () => {
    for (const layout of [buildThreadLayout(SOLO, ctx("show")), buildThreadLayout(SOLO, ctx(mode, { exempt: true }))]) {
      expect(layout.plans.size).toBe(0);
      for (const block of layout.blocks) if (block.kind === "user" || block.kind === "turn") expect(block.showName).toBe(true);
    }
    const withTeam = [...SOLO, card("t1", "incoming"), reply("w", { agentId: "writer" })];
    const showLayout = buildThreadLayout(withTeam, ctx("show"));
    for (const row of withTeam) expect(planOf(showLayout, row.id).showName, row.id).not.toBe(false);
    for (const block of showLayout.blocks) if (block.kind === "user" || block.kind === "turn") expect(block.showName).toBe(true);
  });

  it("keeps the operator's and own agent's names hidden when a teammate takes part, folded or opened", () => {
    const rows = [operator("u1", "ask the reviewer"), reply("a1"), card("t1", "outgoing"), card("t2", "incoming"), reply("a2")];
    for (const open of [new Set<string>(), new Set(["t1"])]) {
      const layout = buildThreadLayout(rows, ctx(mode, { open }));
      expect(planOf(layout, "t1").draw).toBe(open.size === 0 ? "none" : "row");
      expect(named(rows, { open })).toEqual({ u1: false, a1: false, t1: true, t2: true, a2: false });
      expect(layout.blocks.map((block) => block.kind === "turn" ? block.showName : block.kind === "user" ? block.showName : null)).toEqual([false, false]);
    }
  });

  it("hides the operator's and own agent's names beside every other participant, while keeping the other participant's name", () => {
    const person: LayoutRow = { id: "p", role: "user", content: text("hello"), metadata: { custom: { remotePeer: { author: { kind: "human", displayName: "Robin", peerId: "peer-1" } } } } };
    const caller: LayoutRow = { id: "c", role: "user", content: text("hello"), metadata: { custom: { caller: { label: "Caller" } } } };
    const source: LayoutRow = { id: "l", role: "user", content: text("hello"), metadata: { custom: { localSource: { kind: "email" } } } };
    // Another session of this installation (a harness peer's post, a `sessions_send` with no record of its own).
    const peer: LayoutRow = { id: "x", role: "user", content: text("from a peer"), metadata: { custom: { interSession: { sourceSessionKey: "agent:other:main" } } } };
    const others = [
      card("t1", "outgoing"),
      card("t2", "incoming"),
      harnessReport("h1"),
      person,
      caller,
      source,
      peer,
      reply("w", { agentId: "writer" }),
      reply("i", { importedFrom: { source: "chatgpt" } }),
      reply("s", { scheduledTask: { jobId: "j", jobName: "n", status: "ok" } }),
      reply("v", { remoteLiveVoice: { speaker: "voice-model", provider: "openai" } }),
    ];
    for (const other of others) {
      expect(named([operator("u"), reply("a1"), other]), other.id).toEqual({ u: false, a1: false, [other.id]: true });
    }
  });

  it("hides the chat's own agent by explicit agentId and a failed attempt of its own", () => {
    const notice: LayoutRow = { id: "n", role: "user", content: text("joined"), metadata: { custom: { remotePeer: { author: { kind: "notice" } } } } };
    const rows = [operator("u"), reply("a1", { agentId: "main" }), reply("f", { failedAttempt: { reason: "error" } }), notice];
    expect(named(rows)).toMatchObject({ u: false, a1: false, f: false });
  });

  it("shows another agent's name on its own reply while hiding the operator's and own agent's in the same thread", () => {
    const rows = [operator("u1"), reply("a1", { agentId: "main" }), reply("w1", { agentId: "writer" }), reply("a2", { agentId: "main" })];
    expect(named(rows, { ownAgentId: "main" })).toEqual({ u1: false, a1: false, w1: true, a2: false });
    const layout = buildThreadLayout(rows, ctx(mode, { ownAgentId: "main" }));
    expect(layout.blocks.map((block) => (block.kind === "turn" || block.kind === "user" ? [block.kind, block.showName] : null))).toEqual([
      ["user", false],
      ["turn", false],
      ["turn", true],
      ["turn", false],
    ]);
  });
});
