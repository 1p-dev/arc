/**
 * What the thread draws around an agent's messages, per mode (`lib/thread-layout`): plain rows in, blocks and
 * per-row plans out. The rows are the thread's converted rows, as small as the layout reads them.
 */
import { describe, expect, it } from "vitest";
import { buildThreadLayout, MODE_RULES, planOf, SHOW_PLAN, type LayoutContext, type LayoutRow } from "@/lib/thread-layout";

const record = (from: string, to: string, direction: "incoming" | "outgoing") => ({
  threadId: "t-1",
  fromAgentId: from,
  fromSessionKey: `agent:${from}:main`,
  toAgentId: to,
  deliveryMode: "wake",
  direction,
});

type Meta = Record<string, unknown>;
const text = (value: string) => [{ type: "text", text: value }];

const operator = (id: string, words = "ask"): LayoutRow => ({ id, role: "user", content: text(words) });
const reply = (id: string, custom: Meta = {}, extra: Partial<LayoutRow> = {}): LayoutRow => ({
  id,
  role: "assistant",
  content: text(`reply ${id}`),
  status: { type: "complete" },
  metadata: { custom },
  ...extra,
});
/** A reply with nothing to read: a `tools_load` and no words. */
const stepsOnly = (id: string, custom: Meta = {}, extra: Partial<LayoutRow> = {}): LayoutRow => ({
  id,
  role: "assistant",
  content: [{ type: "tool-call", toolName: "tools_load", toolCallId: `call-${id}`, args: {} }],
  status: { type: "complete" },
  metadata: { custom },
  ...extra,
});
/** The chat's own agent messaging a teammate and saying nothing else. */
const teammateStep = (id: string): LayoutRow => ({
  id,
  role: "assistant",
  content: [{ type: "tool-call", toolName: "teammate", toolCallId: `call-${id}`, args: {} }],
  status: { type: "complete" },
});
const card = (id: string, direction: "incoming" | "outgoing" = "incoming", other = "researcher"): LayoutRow => ({
  id,
  role: "user",
  content: text(`card ${id}`),
  metadata: {
    custom: { teamChat: direction === "incoming" ? record(other, "main", direction) : record("main", other, direction) },
  },
});
/** The turn the runtime stamps on the operator's row and on an incoming message between agents, and on no reply. */
const stamp = (row: LayoutRow, turnNo: number): LayoutRow => ({
  ...row,
  metadata: { ...row.metadata, custom: { ...row.metadata?.custom, entryLocators: [{ entryId: `entry-${row.id}`, turnNo }] } },
});
const harnessReport = (id: string): LayoutRow => ({
  id,
  role: "user",
  content: text("report"),
  metadata: {
    custom: { remotePeer: { author: { kind: "agent", displayName: "agent:claude:acp:922e5e46-c93d-4921-86b3-7cef62769e45", peerId: "mcp:agent:claude:acp:922e5e46-c93d-4921-86b3-7cef62769e45" } } },
  },
});
const noReply = (id: string): LayoutRow => ({ id, role: "assistant", content: text("NO_REPLY"), status: { type: "complete" } });

const ctx = (mode: LayoutContext["mode"], extra: Partial<LayoutContext> = {}): LayoutContext => ({
  mode,
  exempt: false,
  ownAgentId: "main",
  ...extra,
});

const usage = (input: number, output: number, cacheRead = 0, calls?: number) => ({
  input,
  output,
  cacheRead,
  ...(calls ? { calls } : {}),
});

/** The turn of Frank's complaint: asks, then the agent works, writes to a teammate and gets answers back. */
const EXCHANGE: LayoutRow[] = [
  operator("u1", "research X"),
  stepsOnly("s0"),
  reply("a1", { model: "opus-4.6", usage: usage(1000, 100, 4000) }),
  card("t1", "outgoing"),
  stepsOnly("s1"),
  card("t2", "incoming"),
  stepsOnly("s2"),
  card("t3", "incoming"),
  reply("a2", { model: "opus-4.6", usage: usage(500, 130, 2000) }),
];

const turns = (rows: LayoutRow[], mode: LayoutContext["mode"], extra: Partial<LayoutContext> = {}) =>
  buildThreadLayout(rows, ctx(mode, extra)).blocks.flatMap((block) => (block.kind === "turn" ? [block] : []));

describe("show", () => {
  it("lays every row out on its own, each reply with its own footer, and plans nothing", () => {
    const layout = buildThreadLayout(EXCHANGE, ctx("show"));
    expect(layout.blocks.map((block) => (block.kind === "turn" ? `turn:${block.id}` : `${block.kind}:${block.rowId}`))).toEqual([
      "user:u1",
      "turn:s0",
      "turn:a1",
      "card:t1",
      "turn:s1",
      "card:t2",
      "turn:s2",
      "card:t3",
      "turn:a2",
    ]);
    for (const block of layout.blocks) {
      if (block.kind === "turn") {
        expect(block.pieces).toHaveLength(1);
        expect(block.footer?.pieceIds).toEqual([block.id]);
        expect(block.team).toBeNull();
      }
    }
    expect(layout.plans.size).toBe(0);
    for (const row of EXCHANGE) expect(planOf(layout, row.id)).toBe(SHOW_PLAN);
    expect(SHOW_PLAN).toEqual({ draw: "row", footer: "own" });
  });

  it("is what an exempt chat gets, whatever its mode says", () => {
    for (const mode of ["compact", "hide"] as const) {
      const layout = buildThreadLayout(EXCHANGE, ctx(mode, { exempt: true }));
      expect(layout.mode).toBe("show");
      expect(layout.plans.size).toBe(0);
      expect(layout.blocks).toHaveLength(EXCHANGE.length);
    }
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
    expect(turn.team).toMatchObject({ turnId: "s0", count: 3, agentIds: ["main", "researcher"], names: [], open: false, lineRowId: "t1" });
  });

  it("draws one footer for the turn, on its last reply with something to read, summed over every reply", () => {
    const [turn] = turns(EXCHANGE, mode);
    expect(turn.footer).toMatchObject({
      rowId: "a2",
      pieceIds: ["s0", "a1", "s1", "s2", "a2"],
      models: ["opus-4.6"],
    });
    expect(turn.footer?.usage).toMatchObject({ input: 1500, output: 230, cacheRead: 6000, calls: 2 });
    const plans = buildThreadLayout(EXCHANGE, ctx(mode)).plans;
    expect(plans.get("a2")).toMatchObject({ draw: "row", footer: "turn", turn: { rowId: "a2" } });
    expect(plans.get("a1")?.chip).toBeUndefined();
    expect(plans.get("a1")).toEqual({ draw: "row", footer: "none" });
    // Exactly one row of the turn draws a footer.
    expect([...plans.values()].filter((plan) => plan.footer !== "none")).toHaveLength(1);
  });

  it("never draws a reply with nothing to read as a row of its own", () => {
    const plans = buildThreadLayout(EXCHANGE, ctx(mode)).plans;
    for (const id of ["s0", "s1", "s2"]) expect(plans.get(id)).toEqual({ draw: "none", footer: "none" });
    // Open or not.
    const open = buildThreadLayout(EXCHANGE, ctx(mode, { open: new Set(["s0"]) })).plans;
    for (const id of ["s0", "s1", "s2"]) expect(open.get(id)?.draw).toBe("none");
  });

  it("folds the messages between agents behind the chip until the turn is opened, then draws them in place", () => {
    const closed = buildThreadLayout(EXCHANGE, ctx(mode)).plans;
    for (const id of ["t1", "t2", "t3"]) expect(closed.get(id)?.draw).toBe("none");
    // The chip is drawn by the row that draws the turn's footer, and there is no line in the flow.
    expect(closed.get("a2")?.chip).toMatchObject({ turnId: "s0", count: 3, open: false });
    expect([...closed.values()].filter((plan) => plan.line)).toEqual([]);

    const opened = buildThreadLayout(EXCHANGE, ctx(mode, { open: new Set(["s0"]) })).plans;
    for (const id of ["t1", "t2", "t3"]) expect(opened.get(id)?.draw).toBe("row");
    expect(opened.get("a2")?.chip).toMatchObject({ count: 3, open: true });
  });

  it("marks each message of an opened turn to fade in, and nothing else, so it is added as a change that can be followed", () => {
    const closed = buildThreadLayout(EXCHANGE, ctx(mode)).plans;
    expect([...closed.values()].filter((plan) => plan.reveal)).toEqual([]);
    const opened = buildThreadLayout(EXCHANGE, ctx(mode, { open: new Set(["s0"]) })).plans;
    expect([...opened.entries()].filter(([, plan]) => plan.reveal).map(([id]) => id).sort()).toEqual(["t1", "t2", "t3"]);
  });

  it("counts a turn's messages once, however many replies with only steps sit between them", () => {
    // Three cards, three steps-only replies between them: one tally of 3 and not three tallies of 1.
    const chips = [...buildThreadLayout(EXCHANGE, ctx(mode)).plans.values()].filter((plan) => plan.chip);
    expect(chips).toHaveLength(1);
    expect(chips[0].chip?.count).toBe(3);
  });

  it("sums a turn's steps, models and times, and the usage the way a merged reply sums it", () => {
    const rows = [
      operator("u"),
      reply("a1", { model: "opus-4.6", usage: usage(1000, 100, 4000, 3), usageAccounting: { version: 1, epoch: 0, sinceCompaction: { input: 1, output: 1, cacheRead: 1, cacheWrite: 0 } } }, { stepCount: 2, createdAt: 100 }),
      card("t1", "outgoing"),
      reply("a2", { model: "sonnet-4.5", usage: usage(200, 50, 800), usageAccounting: { version: 1, epoch: 0, sinceCompaction: { input: 9, output: 9, cacheRead: 9, cacheWrite: 0 } } }, { stepCount: 3, createdAt: 200 }),
      stepsOnly("s", { model: "sonnet-4.5" }, { stepCount: 1, createdAt: 300 }),
    ];
    const [turn] = turns(rows, mode);
    expect(turn.footer).toMatchObject({ rowId: "a2", steps: 6, firstAt: 100, lastAt: 300, models: ["opus-4.6", "sonnet-4.5"] });
    expect(turn.footer?.usage).toMatchObject({ input: 1200, output: 150, cacheRead: 4800, calls: 4 });
    // The running total is cumulative in each reply: the newest wins.
    expect(turn.footer?.usageAccounting?.sinceCompaction.input).toBe(9);
  });

  it("names the model that answered last last, and one model when they agree", () => {
    const rows = [
      reply("a1", { model: "opus-4.6" }),
      reply("a2", { model: "sonnet-4.5" }),
      reply("a3", { model: "opus-4.6" }),
    ];
    expect(turns(rows, mode)[0].footer?.models).toEqual(["sonnet-4.5", "opus-4.6"]);
    expect(turns([reply("a1", { model: "opus-4.6" }), reply("a2", { model: "opus-4.6" })], mode)[0].footer?.models).toEqual([
      "opus-4.6",
    ]);
  });

  it("does not name a model the runtime wrote as a placeholder", () => {
    const rows = [reply("a1", { provider: "player-one", model: "acp-runtime" }), reply("a2", { model: "opus-4.6" })];
    expect(turns(rows, mode)[0].footer?.models).toEqual(["opus-4.6"]);
  });

  it("draws a turn that holds only steps with its last reply's footer alone, and no empty row besides", () => {
    const rows = [operator("u"), stepsOnly("s1"), card("t1", "outgoing"), stepsOnly("s2")];
    const layout = buildThreadLayout(rows, ctx(mode));
    expect(layout.plans.get("s1")).toEqual({ draw: "none", footer: "none" });
    expect(layout.plans.get("s2")).toMatchObject({ draw: "row", footer: "turn" });
    expect(layout.plans.get("t1")?.draw).toBe("none");
  });

  it("keeps a reply that is still running on screen: its progress line is what the operator watches", () => {
    const rows = [operator("u"), reply("a1"), card("t1", "outgoing"), stepsOnly("s2", {}, { isRunning: true })];
    const plans = buildThreadLayout(rows, ctx(mode)).plans;
    // The settled reply keeps the footer; the running one draws its line and no footer of its own.
    expect(plans.get("a1")).toMatchObject({ draw: "row", footer: "turn" });
    expect(plans.get("s2")).toEqual({ draw: "row", footer: "none" });
    // Once it has settled with nothing to read, it folds away.
    const settled = buildThreadLayout([...rows.slice(0, 3), stepsOnly("s2")], ctx(mode)).plans;
    expect(settled.get("s2")).toEqual({ draw: "none", footer: "none" });
  });

  it("leaves a turn of one reply with its own footer, as it was", () => {
    const rows = [operator("u"), reply("a1", { usage: usage(10, 5) })];
    // Nobody else takes part, so its name is left out.
    expect(buildThreadLayout(rows, ctx(mode)).plans.get("a1")).toEqual({ draw: "row", footer: "own", showName: false });
  });

  it("makes no tally of the agent's own steps alone: a message to a teammate with no answer is no exchange", () => {
    const [turn] = turns([operator("u"), teammateStep("s1"), reply("a1")], mode);
    expect(turn.team).toBeNull();
    expect(turn.footer?.rowId).toBe("a1");
  });

  it("ends a turn at the operator's message, a steer in the middle of a reply included", () => {
    const rows = [
      operator("u1"),
      reply("a1", { usage: usage(100, 10) }),
      card("t1", "outgoing"),
      operator("steer", "no, the other one"),
      reply("a2", { usage: usage(200, 20) }),
    ];
    const layout = buildThreadLayout(rows, ctx(mode));
    expect(layout.blocks.map((block) => block.kind)).toEqual(["user", "turn", "user", "turn"]);
    const [first, second] = turns(rows, mode);
    expect(first.footer).toMatchObject({ rowId: "a1", pieceIds: ["a1"] });
    expect(first.team?.count).toBe(1);
    expect(second.footer).toMatchObject({ rowId: "a2", pieceIds: ["a2"] });
    expect(second.team).toBeNull();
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
    expect(turn.team).toMatchObject({ count: 1, lineRowId: "live-team-chat:call-9:0" });
    expect(turn.footer).toMatchObject({ rowId: "__optimistic__7f3" });
    expect(turn.footer?.usage).toMatchObject({ input: 140, output: 15, calls: 2 });
  });

  it("shows one turn with one piece more, not a second stack of footers, where the tail is duplicated", () => {
    // The sync layer drew the same reply twice (the overlay and the durable row). The layout does not dedupe.
    const rows = [operator("u1"), reply("a1"), reply("__optimistic__dup", { liveTail: true })];
    const layout = buildThreadLayout(rows, ctx(mode));
    expect(layout.blocks.map((block) => block.kind)).toEqual(["user", "turn"]);
    expect(["a1", "__optimistic__dup"].map((id) => layout.plans.get(id)?.footer)).toEqual(["none", "turn"]);
  });

  it("does not join replies of different authors", () => {
    const rows = [operator("u"), reply("a1", { agentId: "main" }), reply("a2", { agentId: "writer" })];
    expect(turns(rows, mode).map((turn) => turn.id)).toEqual(["a1", "a2"]);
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
    const ids = (rows: LayoutRow[]) => turns(rows, mode).map((turn) => turn.footer?.pieceIds ?? []);
    const ask = (id = "u1", turnNo = 3) => stamp(operator(id), turnNo);
    const incoming = (id: string, turnNo: number, other = "researcher") => stamp(card(id, "incoming", other), turnNo);

    it("does not let a message nobody asked for join the turn that ended before it, nor take its footer", () => {
      // A teammate writes unasked, an hour after the answer, and the agent replies in a turn of its own: two turns, and
      // the first answer keeps its footer.
      const rows = [ask(), reply("a1"), incoming("t1", 9), reply("a2")];
      expect(ids(rows)).toEqual([["a1"], ["a2"]]);
      const plans = buildThreadLayout(rows, ctx(mode)).plans;
      expect(plans.get("a1")?.footer).toBe("own");
      expect(plans.get("a2")?.footer).toBe("own");
    });

    it("starts the new turn at the card, with the card in it", () => {
      const [first, second] = turns([ask(), reply("a1"), incoming("t1", 9), reply("a2")], mode);
      expect(first.pieces.map((piece) => piece.rowId)).toEqual(["a1"]);
      expect(second.pieces.map((piece) => piece.rowId)).toEqual(["t1", "a2"]);
      expect(second.team).toMatchObject({ count: 1, lineRowId: "t1" });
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
    expect(layout.plans.get("q")).toBeDefined();
    const lone = buildThreadLayout([operator("u"), noReply("q1"), reply("a1")], ctx(mode));
    expect(lone.blocks.map((block) => block.kind)).toEqual(["user", "other", "turn"]);
  });

  it("names the agents of an exchange, the chat's own first, and the harness that reported", () => {
    const rows = [operator("u"), teammateStep("s1"), harnessReport("h1"), card("t1", "incoming", "writer"), reply("a1")];
    const [turn] = turns(rows, mode);
    expect(turn.team).toMatchObject({ count: 2, lineRowId: "h1", agentIds: ["main", "writer"], names: ["Claude Code · e45"] });
  });

  it("holds a turn of messages between agents and no reply, with no footer: a line in the flow stands for them", () => {
    const rows = [operator("u"), harnessReport("h1"), harnessReport("h2")];
    const [turn] = turns(rows, mode);
    expect(turn).toMatchObject({ id: "h1", footer: null });
    expect(turn.team?.count).toBe(2);
    const plans = buildThreadLayout(rows, ctx(mode)).plans;
    expect(plans.get("h1")?.line).toMatchObject({ count: 2 });
    expect([...plans.values()].filter((plan) => plan.chip)).toEqual([]);
  });

  it("keeps the turn's id as pieces join, and the open state with it", () => {
    const before = EXCHANGE.slice(0, 6);
    const open = new Set(["s0"]);
    const a = turns(before, mode, { open })[0];
    const b = turns([...before, card("t9", "incoming")], mode, { open })[0];
    expect(a.id).toBe(b.id);
    expect(a.team).toMatchObject({ open: true, count: 2 });
    expect(b.team).toMatchObject({ open: true, count: 3 });
  });

  it("is a pure function of its rows", () => {
    const first = buildThreadLayout(EXCHANGE, ctx(mode));
    const again = buildThreadLayout(EXCHANGE, ctx(mode));
    expect(again.blocks).toEqual(first.blocks);
    expect([...again.plans]).toEqual([...first.plans]);
  });
});

describe.each(["compact", "hide"] as const)("what stands for the messages while the reply that draws the footer is starting, in %s", (mode) => {
  it("is the line in the flow, until that reply has words, and then the chip", () => {
    const starting = [operator("u"), stepsOnly("s1"), card("t1", "incoming"), stepsOnly("r", {}, { isRunning: true })];
    const plans = buildThreadLayout(starting, ctx(mode)).plans;
    // The running reply draws only its progress line: no chip beside it. The line stands where the first message is.
    expect(plans.get("r")?.chip).toBeUndefined();
    expect(plans.get("t1")?.line).toMatchObject({ count: 1 });

    const words = [...starting.slice(0, 3), reply("r", {}, { isRunning: true })];
    const talking = buildThreadLayout(words, ctx(mode)).plans;
    expect(talking.get("r")?.chip).toMatchObject({ count: 1 });
    expect(talking.get("t1")?.line).toBeUndefined();
  });

  it("is the chip beside an earlier reply's footer, where one has words and a later one is starting", () => {
    const rows = [operator("u"), reply("a1"), card("t1", "outgoing"), stepsOnly("r", {}, { isRunning: true })];
    const plans = buildThreadLayout(rows, ctx(mode)).plans;
    expect(plans.get("a1")?.chip).toMatchObject({ count: 1 });
    expect(plans.get("t1")?.line).toBeUndefined();
  });
});

describe("the modes are rows of one table", () => {
  it("says what each draws for the messages between agents and for names", () => {
    expect(MODE_RULES.show).toEqual({ aggregate: false, teamPieces: "card", tally: "none", quietTally: false, hideObviousNames: false });
    expect(MODE_RULES.compact).toEqual({ aggregate: true, teamPieces: "fold", tally: "chip", quietTally: false, hideObviousNames: true });
    // Hide keeps the chip, muted: an answer never comes from nowhere.
    expect(MODE_RULES.hide).toEqual({ aggregate: true, teamPieces: "fold", tally: "chip", quietTally: true, hideObviousNames: true });
  });

  it("lays compact and hide out alike", () => {
    expect(buildThreadLayout(EXCHANGE, ctx("hide")).blocks).toEqual(buildThreadLayout(EXCHANGE, ctx("compact")).blocks);
  });
});

// Frank, 23 Nov 14:37: "Frank" sits over the operator's message though nobody else is in the chat.
describe.each(["compact", "hide"] as const)("names in %s", (mode) => {
  const SOLO = [operator("u1"), reply("a1"), reply("a2"), operator("u2", "and?"), reply("a3")];
  const named = (rows: LayoutRow[]) => {
    const layout = buildThreadLayout(rows, ctx(mode));
    return Object.fromEntries(rows.map((row) => [row.id, planOf(layout, row.id).showName !== false]));
  };

  it("leaves out the operator's name and the chat's own agent's while nobody else takes part", () => {
    expect(named(SOLO)).toEqual({ u1: false, a1: false, a2: false, u2: false, a3: false });
    const layout = buildThreadLayout(SOLO, ctx(mode));
    expect(layout.blocks.map((block) => block.kind === "turn" ? block.showName : block.kind === "user" ? block.showName : null)).toEqual([false, false, false, false]);
  });

  it("keeps every name in show", () => {
    const layout = buildThreadLayout(SOLO, ctx("show"));
    expect(layout.plans.size).toBe(0);
    for (const block of layout.blocks) if (block.kind === "user" || block.kind === "turn") expect(block.showName).toBe(true);
  });

  it("brings every name back, in the whole thread, once anyone else takes part", () => {
    // Counted over the thread, so the rows before the teammate's message have their names too.
    expect(named([...SOLO, card("t1", "incoming")])).toEqual({ u1: true, a1: true, a2: true, u2: true, a3: true, t1: true });
  });

  // Frank, 23 Nov 21:27 (relayed through mc): a teammate exchange counts as someone else in the chat. The names are for
  // chats with only the operator and the primary agent; they do not go from a turn with a teammate exchange, folded or open.
  it("keeps every name beside a folded teammate exchange, and beside the same exchange opened", () => {
    const rows = [operator("u1", "ask the reviewer"), reply("a1"), card("t1", "outgoing"), card("t2", "incoming"), reply("a2")];
    for (const open of [new Set<string>(), new Set(["a1"])]) {
      const layout = buildThreadLayout(rows, ctx(mode, { open }));
      // The turn's messages are folded behind the chip, or drawn in place, and either way no name is left out.
      expect(planOf(layout, "t1").draw).toBe(open.size === 0 ? "none" : "row");
      for (const row of rows) expect(planOf(layout, row.id).showName, row.id).not.toBe(false);
      for (const block of layout.blocks) if (block.kind === "user" || block.kind === "turn") expect(block.showName).toBe(true);
    }
  });

  it("counts a teammate, an agent from outside, a guest, a caller, another agent's reply, an imported or scheduled reply and a voice line", () => {
    const person: LayoutRow = { id: "p", role: "user", content: text("hello"), metadata: { custom: { remotePeer: { author: { kind: "human", displayName: "Robin", peerId: "peer-1" } } } } };
    const caller: LayoutRow = { id: "c", role: "user", content: text("hello"), metadata: { custom: { caller: { label: "Caller" } } } };
    const source: LayoutRow = { id: "l", role: "user", content: text("hello"), metadata: { custom: { localSource: { kind: "email" } } } };
    // Another session of this installation (a harness peer's post, a `sessions_send` with no record of its own).
    const peer: LayoutRow = { id: "x", role: "user", content: text("from a peer"), metadata: { custom: { interSession: { sourceSessionKey: "agent:other:main" } } } };
    const others = [
      card("t1", "outgoing"),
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
    for (const other of others) expect(named([operator("u"), reply("a1"), other]), other.id).toMatchObject({ u: true, a1: true });
  });

  it("does not count the chat's own agent by another name, a failed attempt of its own, or a notice from a connected instance", () => {
    const notice: LayoutRow = { id: "n", role: "user", content: text("joined"), metadata: { custom: { remotePeer: { author: { kind: "notice" } } } } };
    const rows = [operator("u"), reply("a1", { agentId: "main" }), reply("f", { failedAttempt: { reason: "error" } }), notice];
    expect(named(rows)).toMatchObject({ u: false, a1: false, f: false });
  });

  it("keeps names once they have shown in the chat (the rows are only what has loaded)", () => {
    expect(buildThreadLayout(SOLO, ctx(mode)).namesNeeded).toBe(false);
    const sticky = buildThreadLayout(SOLO, ctx(mode, { namesSticky: true }));
    expect(sticky.namesNeeded).toBe(true);
    expect(Object.values(Object.fromEntries(SOLO.map((row) => [row.id, planOf(sticky, row.id).showName !== false])))).toEqual([true, true, true, true, true]);
    expect(buildThreadLayout([...SOLO, card("t1", "incoming")], ctx(mode)).namesNeeded).toBe(true);
  });

  it("keeps the name of a reply by someone other than the chat's own agent even where no one else is counted", () => {
    const [turn] = turns([reply("w", { agentId: "writer" })], mode, { ownAgentId: "main" });
    expect(turn.showName).toBe(true);
  });
});
