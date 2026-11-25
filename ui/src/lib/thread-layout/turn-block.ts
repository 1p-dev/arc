/** A turn drawn from the rows it gathered: its pieces, its footers, the runs of its messages between agents, and what each row draws. */
import type { RowClass } from "./classify-row";
import { footerOwners, type Slot } from "./turn-footer-owners";
import { sumTurnFooter } from "./turn-footer";
import type { LayoutRow, RowPlan, TeamTally, ThreadBlock, TurnFooter, TurnPiece } from "./types";

export type DraftPiece = { row: LayoutRow; cls: RowClass };

export type TurnBlock = Extract<ThreadBlock, { kind: "turn" }>;

function slotOf({ row, cls }: DraftPiece): Slot {
  if (cls.kind === "team") return "team";
  if (cls.kind === "quiet") return "quiet";
  if (cls.kind === "reply" && cls.hasBody && !cls.teammateStep) return "body";
  return row.isRunning === true ? "starting" : "silent";
}

function pieceOf(piece: DraftPiece): TurnPiece {
  const slot = slotOf(piece);
  const rowId = piece.row.id;
  if (slot === "team") return { kind: "team", rowId };
  if (slot === "quiet") return { kind: "quiet", rowId };
  return { kind: slot === "body" ? "body" : "steps", rowId };
}

/** What a run of messages between agents stands for: how many, and which agents take part, the chat's own first. */
function tallyOf(cards: readonly DraftPiece[], ownAgentId: string | null | undefined, open: ReadonlySet<string> | undefined): TeamTally {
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

export type DrawnTurn = {
  block: TurnBlock;
  plans: Map<string, RowPlan>;
  /** The chips the turn's runs stand for, by the row that holds each: a row of this turn, or the one standing above it. */
  chips: Map<string, TeamTally>;
  /** The row whose footer stands just above whatever comes next, or null where nothing does. */
  host: string | null;
};

/**
 * The turn's block and what each of its rows draws.
 *
 * Footers (`turn-footer-owners.ts`): a reply with something to read draws its own; a reply with nothing to read gives
 * up its row, and its steps and usage go into a footer beside it. While a reply is running it draws its progress line
 * and no footer; it is the footer's slot.
 *
 * Messages between agents: each stretch of them, with no reply drawn between, is a run, and a run is one chip, held by
 * the footer row of what stands just above it (`host`: a reply, or whatever the caller says stood there when the turn
 * began, the operator's own message). Two runs with a reply between them are two chips, even in one turn. Where nothing
 * can hold it (no row with a footer above, or the one above is running) a line in the flow stands for the run. A run
 * draws as its cards once opened.
 */
export function drawTurn(
  draft: readonly DraftPiece[],
  authorId: string,
  ownAgentId: string | null | undefined,
  { open, namesNeeded, hostBefore }: { open: ReadonlySet<string> | undefined; namesNeeded: boolean; hostBefore: string | null },
): DrawnTurn {
  const id = draft[0].row.id;
  const pieces = draft.map(pieceOf);
  const slots = draft.map(slotOf);
  const owners = footerOwners(draft, slotOf);
  const footers: TurnFooter[] = [...owners].map(([rowId, rows]) => sumTurnFooter(rows, rowId));

  // The runs: the messages between agents with no row that draws something between them.
  type Run = { host: string | null; cards: DraftPiece[] };
  const runs: Run[] = [];
  let host = hostBefore;
  let run: Run | null = null;
  draft.forEach((piece, index) => {
    const slot = slots[index];
    if (slot === "team") {
      if (!run) {
        run = { host, cards: [] };
        runs.push(run);
      }
      run.cards.push(piece);
      return;
    }
    if (slot === "body") {
      host = piece.row.isRunning === true ? null : piece.row.id;
      run = null;
    } else if (slot === "starting") {
      host = null;
      run = null;
    } else if (slot === "silent" && owners.has(piece.row.id)) {
      // A group of replies with nothing to read and no footer to join draws a row of its own, where its last reply stands.
      host = piece.row.id;
      run = null;
    }
  });
  const tallies = runs.map((r) => tallyOf(r.cards, ownAgentId, open));
  const chips = new Map<string, TeamTally>();
  const lines = new Map<string, TeamTally>();
  runs.forEach((r, index) => {
    if (r.host) chips.set(r.host, tallies[index]);
    else lines.set(r.cards[0].row.id, tallies[index]);
  });
  const openRuns = new Set(tallies.filter((t) => t.open).map((t) => t.runId));
  const runOf = new Map<string, TeamTally>();
  runs.forEach((r, index) => r.cards.forEach((card) => runOf.set(card.row.id, tallies[index])));

  // The chat's own agent is plain; a failed attempt is its too.
  const plain = authorId === `agent:${ownAgentId ?? ""}` || authorId.startsWith("failed:");
  const showName = namesNeeded || !plain;

  const plans = new Map<string, RowPlan>();
  draft.forEach(({ row, cls }, index) => {
    const slot = slots[index];
    let plan: RowPlan;
    if (slot === "team" || slot === "quiet") {
      // A message between agents, or a row drawn as nothing, sits behind its run's chip while the run is folded.
      const tally = runOf.get(row.id);
      const shown = !tally || openRuns.has(tally.runId);
      plan = { draw: shown ? "row" : "none", footer: "none", ...(tally && openRuns.has(tally.runId) ? { reveal: true as const } : {}) };
      const line = lines.get(row.id);
      if (line) plan = { ...plan, line };
    } else {
      const carried = owners.get(row.id);
      const draws = slot === "body" || slot === "starting" || carried !== undefined;
      const footerKind = carried ? (carried.length > 1 ? "turn" : "own") : "none";
      plan = {
        draw: draws ? "row" : "none",
        footer: footerKind,
        ...(carried && carried.length > 1 ? { turn: footers.find((f) => f.rowId === row.id) } : {}),
        ...(showName ? {} : { showName: false as const }),
      };
    }
    plans.set(row.id, plan);
  });
  return { block: { kind: "turn", id, authorId, showName, pieces, footers, runs: tallies }, plans, chips, host };
}
