/**
 * The messages between agents, by where they arrived: each stretch of them with nothing drawn between is a run, and
 * a run is one chip, whatever turn its messages belong to (Frank, 25 Nov 2026: the icons are independent of the turns
 * and sit where they reveal; a turn that sends two messages with words between them shows the icon twice).
 *
 * The chip stands on the footer row just above the run: a settled reply's, a row of replies with nothing to read, or
 * the operator's own bubble. It takes no height, and opening it draws the run's messages just below it. A reply that
 * is still running holds no chip: its footer's place holds its progress line. Where nothing above the run has a footer
 * (a notice card, the start of the thread, a reply still running), a line in the flow (compact) or a marker (hide)
 * stands on the run's first message instead.
 */
import type { RowClass } from "./classify-row";
import { isOperatorBubble } from "./names";
import type { LayoutRow, RowPlan, TeamTally } from "./types";

/**
 * What a row is to the runs once its own plan is known: a message between agents (`card`), a row that draws nothing
 * and so stands between nothing (`through`), a row whose footer row a chip can stand on (`host`), or anything else
 * drawn, which ends what stood above (`end`).
 */
export type RunStand = "card" | "through" | "host" | "end";

export function runStandOf(row: LayoutRow, cls: RowClass, plan: RowPlan | undefined): RunStand {
  if (cls.kind === "team") return "card";
  if (cls.kind === "quiet") return "through";
  if (cls.kind === "user") return isOperatorBubble(row) && plan?.footer !== "none" ? "host" : "end";
  if (cls.kind !== "reply") return "end";
  if (plan?.draw === "none") return "through";
  if (row.isRunning === true) return "end";
  return plan?.footer === "none" ? "end" : "host";
}

/** What a run stands for: how many messages, and which agents take part, the chat's own first. */
function tallyOf(cards: readonly { row: LayoutRow; cls: RowClass }[], ownAgentId: string | null | undefined, open: ReadonlySet<string> | undefined): TeamTally {
  const agents: string[] = [];
  const names: string[] = [];
  for (const { cls } of cards) {
    if (cls.kind !== "team") continue;
    agents.push(...cls.agentIds);
    // An agent from outside speaks to the chat's own agent.
    if (cls.names.length > 0) {
      names.push(...cls.names);
      if (ownAgentId) agents.push(ownAgentId);
    }
  }
  const unique = [...new Set(agents)];
  const runId = cards[0].row.id;
  return {
    runId,
    count: cards.length,
    agentIds: ownAgentId && unique.includes(ownAgentId) ? [ownAgentId, ...unique.filter((a) => a !== ownAgentId)] : unique,
    names: [...new Set(names)],
    open: open?.has(runId) ?? false,
    lineRowId: runId,
  };
}

export type LaidRuns = {
  runs: TeamTally[];
  /** The plan of each message between agents: drawn once its run is opened, and the line on a run's first where no chip can stand. */
  cards: Map<string, RowPlan>;
  /** The chip of each run that has a footer row above it, by that row. One run to a row: what ends a run is what holds the next one's chip. */
  chips: Map<string, TeamTally>;
};

export function layOutRuns(
  rows: readonly LayoutRow[],
  classes: readonly RowClass[],
  stands: readonly RunStand[],
  ownAgentId: string | null | undefined,
  open: ReadonlySet<string> | undefined,
): LaidRuns {
  type Run = { host: string | null; cards: { row: LayoutRow; cls: RowClass }[] };
  const found: Run[] = [];
  let host: string | null = null;
  let run: Run | null = null;
  rows.forEach((row, index) => {
    const stand = stands[index];
    if (stand === "card") {
      if (!run) {
        run = { host, cards: [] };
        found.push(run);
      }
      run.cards.push({ row, cls: classes[index] });
    } else if (stand === "host" || stand === "end") {
      host = stand === "host" ? row.id : null;
      run = null;
    }
  });
  const runs = found.map((r) => tallyOf(r.cards, ownAgentId, open));
  const cards = new Map<string, RowPlan>();
  const chips = new Map<string, TeamTally>();
  found.forEach((r, index) => {
    const tally = runs[index];
    if (r.host) chips.set(r.host, tally);
    r.cards.forEach(({ row }, at) => {
      cards.set(row.id, {
        draw: tally.open ? "row" : "none",
        footer: "none",
        ...(tally.open ? { reveal: true as const } : {}),
        ...(!r.host && at === 0 ? { line: tally } : {}),
      });
    });
  });
  return { runs, cards, chips };
}
