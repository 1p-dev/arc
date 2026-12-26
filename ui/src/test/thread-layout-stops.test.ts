/**
 * Several notices of the operator's own Stop with nothing drawn between them (`lib/thread-layout/repeated-stops.ts`):
 * the thread draws the latest. What is drawn between them depends on the mode and on which messages between agents
 * the operator has opened.
 *
 * Frank, 24 Dec 2026: four "you stopped it" boxes stood side by side, because every Stop started the next waiting
 * message, and those were agents' messages his chat folds away.
 */
import { describe, expect, it } from "vitest";
import { buildThreadLayout, planOf, SHOW_PLAN, type LayoutContext, type LayoutRow } from "@/lib/thread-layout";
import { card, ctx, operator, reply, stepsOnly } from "./thread-layout-fixtures";

type Entry = { id: string; content: string; custom?: Record<string, unknown> };
const entry = (id: string, type: string, data?: Record<string, unknown>, content = ""): Entry => ({
  id,
  content,
  custom: { system: { type, severity: "info", ...(data ? { data } : {}) } },
});
const stop = (id: string) => entry(id, "abort", { reason: "user_stop", interruptedAt: 1_000 });
const agentTimer = (id: string) => entry(id, "timer-callback", { setBy: "agent", uiMessage: "Check the build" });
const having = (row: LayoutRow, entries: Entry[], at: "timelineAfter" | "timelineBefore" = "timelineAfter"): LayoutRow => ({
  ...row,
  metadata: { ...row.metadata, custom: { ...row.metadata?.custom, [at]: entries } },
});
const alone = ({ id, content, custom }: Entry): LayoutRow => ({ id, role: "system", content, metadata: { custom } });

/** The stop notices left out, in thread order. */
const leftOut = (rows: LayoutRow[], mode: LayoutContext["mode"], extra: Partial<LayoutContext> = {}) => {
  const layout = buildThreadLayout(rows, ctx(mode, extra));
  return rows.flatMap((row) => planOf(layout, row.id).overtakenNotices ?? []);
};

/** What the transcript held that day: two agents' messages, then an agent's timer, each stopped in turn. */
const FOUR_STOPS = [
  operator("u"),
  having(reply("a1"), [stop("n1"), entry("e1", "session-end"), entry("e2", "sidekick-mode-changed")]),
  having(card("t1"), [entry("g1", "team-chat-guidance"), stop("n2")]),
  having(card("t2", "incoming", "writer"), [entry("g2", "team-chat-guidance"), stop("n3"), agentTimer("w1"), stop("n4")]),
  having(card("t3"), [entry("g3", "team-chat-guidance")]),
  reply("a2"),
];

describe.each(["compact", "hide"] as const)("%s", (mode) => {
  it("keeps the latest of the stops when what stood between them is folded away or never drawn", () => {
    expect(leftOut(FOUR_STOPS, mode)).toEqual(["n1", "n2", "n3"]);
  });

  it("gives each stop its place under its own message when the operator opens them", () => {
    // Only the agent's timer stood between the last two, and the chat never draws one.
    expect(leftOut(FOUR_STOPS, mode, { open: new Set(["t1"]) })).toEqual(["n3"]);
  });

  it("changes nothing else about the rows the notices hang on", () => {
    const layout = buildThreadLayout(FOUR_STOPS, ctx(mode));
    const without = buildThreadLayout(FOUR_STOPS.map((row) => (row.role === "system" ? row : having(row, []))), ctx(mode));
    for (const id of ["a1", "t1", "t2"]) {
      const { overtakenNotices, ...plan } = planOf(layout, id);
      expect(overtakenNotices, id).toHaveLength(1);
      expect(plan, id).toEqual(planOf(without, id));
    }
    for (const id of ["u", "t3", "a2"]) expect(planOf(layout, id).overtakenNotices, id).toBeUndefined();
  });

  it("keeps two stops apart when the line that stands for folded messages is drawn between them", () => {
    // Nothing above the messages has a footer to hold their chip, so their line stands in the flow.
    const rows = [alone(stop("n1")), having(card("t1"), [stop("n2")])];
    expect(planOf(buildThreadLayout(rows, ctx(mode)), "t1").line).toBeDefined();
    expect(leftOut(rows, mode)).toEqual([]);
  });
});

it("draws every stop in show, and in a chat the setting does not apply to, where the messages stand between them", () => {
  expect(leftOut(FOUR_STOPS, "show")).toEqual(["n3"]);
  expect(leftOut(FOUR_STOPS, "compact", { exempt: true })).toEqual(["n3"]);
});

describe.each(["show", "compact", "hide"] as const)("in %s", (mode) => {
  it.each([
    ["the operator's message", operator("m")],
    ["a reply with words", reply("m")],
    ["a reply that shows its steps alone", stepsOnly("m")],
    ["a divider", { id: "m", role: "system", content: "" } as LayoutRow],
  ])("keeps two stops apart when %s stands between them", (_what, between) => {
    expect(leftOut([having(reply("a1"), [stop("n1")]), having(between, [stop("n2")])], mode)).toEqual([]);
  });

  it.each([
    ["a restart's notice", entry("r", "gateway-restart")],
    ["the closer a restart leaves", entry("r", "abort", { reason: "gateway_restart" })],
    ["a stop by somebody else", entry("r", "abort", { reason: "manager_stop" })],
    ["a timer the operator set", entry("r", "timer-callback", { setBy: "person", uiMessage: "Lunch" })],
  ])("draws a stop and %s next to each other as two, and the stops around it", (_what, other) => {
    expect(leftOut([having(reply("a1"), [stop("n1"), other])], mode)).toEqual([]);
    expect(leftOut([having(reply("a1"), [other, stop("n1")])], mode)).toEqual([]);
    expect(leftOut([having(reply("a1"), [stop("n1"), other, stop("n2")])], mode)).toEqual([]);
  });

  it("joins stops that are rows of their own, and one that stands ahead of the operator's message", () => {
    const rows = [alone(stop("n1")), alone(stop("n2")), having(operator("u"), [stop("n3")], "timelineBefore")];
    expect(leftOut(rows, mode)).toEqual(["n1", "n2"]);
  });

  it("knows a stop stored before the marker carried a reason by its text", () => {
    const old = (id: string, words: string) => entry(id, "abort", undefined, words);
    const own = "[Response interrupted by user]";
    expect(leftOut([having(reply("a1"), [old("n1", own), old("n2", own)])], mode)).toEqual(["n1"]);
    expect(leftOut([having(reply("a1"), [old("n1", "[Response interrupted]"), old("n2", own)])], mode)).toEqual([]);
  });

  it("leaves a single stop, and a chat without one, as they were", () => {
    const layout = buildThreadLayout([having(operator("u"), [stop("n1")]), operator("u2")], ctx("show"));
    expect(layout.plans.size).toBe(0);
    expect(planOf(layout, "u")).toBe(SHOW_PLAN);
    expect(leftOut([having(reply("a1"), [stop("n1")]), reply("a2")], mode)).toEqual([]);
  });
});
