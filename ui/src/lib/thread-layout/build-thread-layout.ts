/**
 * What the thread draws around an agent's messages: the rows and the mode in, blocks out. A pure function of its
 * input: no React, no clock. The components draw what it says and decide nothing; each mode is a row of one table
 * (`mode-rules.ts`).
 *
 * A turn is a run of rows by one author: replies, the messages between agents they sent and received, and the rows
 * drawn as nothing. The operator's own row, a row that is not part of the conversation, and a reply of another author
 * (a failed attempt, an imported or scheduled reply, a voice line included) end it. So does a message from a teammate
 * that nobody asked for, by the turn the runtime stamped on it (`continues`, `turn-stamp.ts`). Adjacency is the rule
 * for everything else: a reply carries no turn, so the live reply (no seq yet) and a team-chat preview (no seq) fall
 * in by position. The layout reads what the thread holds and dedupes nothing: a duplicated tail is a turn with one
 * piece more, never a second stack of footers.
 *
 * Each reply with something to read keeps its own footer, and only the replies with nothing to read fold
 * (`turn-footer-owners.ts`), over the whole thread: a fold crosses the messages between agents, which are folded too,
 * and so the turn an incoming one starts. The messages between agents are laid out over the whole thread as well, by
 * where they arrived, not by turn (`team-runs.ts`).
 */
import { classifyRow, hasNoticeAfter, hasNoticeBefore, turnNumbersOf, type RowClass } from "./classify-row";
import { MODE_RULES } from "./mode-rules";
import { isOperatorBubble, threadHasOtherParticipant } from "./names";
import { layOutRuns, runStandOf } from "./team-runs";
import { drawTurn, slotOf, type DraftPiece } from "./turn-block";
import { footerOwners, footerReminders, type FooterPiece } from "./turn-footer-owners";
import { NO_EXCHANGE, nextExchange, startsTurn, type Exchange } from "./turn-stamp";
import { sumTurnFooter } from "./turn-footer";
import type { LayoutContext, LayoutRow, RowPlan, ThreadBlock, ThreadLayout } from "./types";

const NO_PLANS: ReadonlyMap<string, RowPlan> = new Map();

/** What a row draws: as it always did, unless the layout says otherwise. */
export const SHOW_PLAN: RowPlan = { draw: "row", footer: "own" };

/** Every row on its own, as the thread always drew it: each reply with its own footer, each message between agents a card. */
function showBlock(row: LayoutRow, cls: RowClass): ThreadBlock {
  if (cls.kind === "user") return { kind: "user", rowId: row.id, showName: true };
  if (cls.kind === "team") return { kind: "card", rowId: row.id };
  if (cls.kind !== "reply") return { kind: "other", rowId: row.id };
  return {
    kind: "turn",
    id: row.id,
    authorId: cls.authorKey,
    showName: true,
    pieces: [{ kind: cls.hasBody && !cls.teammateStep ? "body" : "steps", rowId: row.id }],
    footers: [sumTurnFooter([row], row.id)],
  };
}

type Draft = {
  authorKey: string | null;
  pieces: DraftPiece[];
  exchange: Exchange;
  /** The turns the row that opened the block carried: the operator's, or the first incoming message's. */
  opened: readonly number[];
};

/**
 * Whether a row continues the turn. A reply, if it is the same author's. An incoming message, unless nobody asked for
 * it and it comes with a turn the block did not open with (`startsTurn`): it is the answer to the agent's own message
 * otherwise. Adjacency decides everything else.
 */
function continues(draft: Draft, row: LayoutRow, cls: RowClass): boolean {
  if (cls.kind === "reply") return draft.authorKey === null || draft.authorKey === cls.authorKey;
  if (cls.kind === "team" && !cls.outgoing) return !startsTurn(draft.exchange, draft.opened, turnNumbersOf(row));
  return true;
}

/**
 * Whether the operator's bubble continues the one just above it (`MODE_RULES.mergeSender`): both are the operator's own
 * words with a footer, and no notice is drawn between them. The name and the avatar stand on the first of a group, the
 * footer under the last.
 */
function continuesBubble(rows: readonly LayoutRow[], classes: readonly RowClass[], index: number): boolean {
  if (index === 0) return false;
  const [above, row] = [rows[index - 1], rows[index]];
  return (
    classes[index].kind === "user" &&
    classes[index - 1].kind === "user" &&
    isOperatorBubble(row) &&
    isOperatorBubble(above) &&
    !hasNoticeAfter(above) &&
    !hasNoticeBefore(row)
  );
}

/** The thread's rows as the footers see them: something is drawn before a reply whose author is not the last reply's. */
function footerPieces(rows: readonly LayoutRow[], classes: readonly RowClass[], foldTeam: boolean): FooterPiece[] {
  let author: string | null = null;
  return rows.map((row, index) => {
    const cls = classes[index];
    const slot = slotOf({ row, cls }, foldTeam);
    if (cls.kind !== "reply") return { row, slot };
    const breakBefore = author !== null && author !== cls.authorKey;
    author = cls.authorKey;
    return breakBefore ? { row, slot, breakBefore } : { row, slot };
  });
}

export function buildThreadLayout(rows: readonly LayoutRow[], ctx: LayoutContext): ThreadLayout {
  const mode = ctx.exempt ? "show" : ctx.mode;
  const rule = MODE_RULES[mode];
  const classes = rows.map((row) => classifyRow(row, ctx.ownAgentId));
  if (!rule.aggregate) {
    return { mode, namesNeeded: true, blocks: rows.map((row, index) => showBlock(row, classes[index])), runs: [], plans: NO_PLANS };
  }

  const foldTeam = rule.teamPieces === "fold";
  const blocks: ThreadBlock[] = [];
  const plans = new Map<string, RowPlan>();
  // Names: counted over every row, so they do not come and go as the thread scrolls, and kept once they have shown.
  const namesNeeded =
    !rule.hideObviousNames || ctx.namesSticky === true || threadHasOtherParticipant(rows, classes, ctx.ownAgentId);
  const merge = rule.mergeSender;
  const continued = rows.map((_, index) => merge && continuesBubble(rows, classes, index));
  const pieces = footerPieces(rows, classes, foldTeam);
  const owners = footerOwners(pieces);
  const remindersByOwner = footerReminders(pieces, owners);
  let draft: Draft | null = null;
  /** The turns the operator's last row carried, for the block that follows it. */
  let opening: readonly number[] = [];
  const close = () => {
    if (!draft) return;
    const done = drawTurn(draft.pieces, draft.authorKey ?? `agent:${ctx.ownAgentId ?? ""}`, ctx.ownAgentId, namesNeeded, owners, remindersByOwner);
    blocks.push(done.block);
    for (const [rowId, plan] of done.plans) plans.set(rowId, plan);
    draft = null;
  };

  rows.forEach((row, index) => {
    const cls = classes[index];
    if (!foldTeam && cls.kind === "team") {
      close();
      blocks.push({ kind: "card", rowId: row.id });
      opening = [];
      return;
    }
    if (cls.kind === "user" || cls.kind === "other" || (cls.kind === "quiet" && !draft)) {
      close();
      if (cls.kind === "user") {
        const follows = continued[index];
        const showName = namesNeeded && !follows;
        // The footer stands under the last bubble of a group only.
        const footerless = continued[index + 1] === true;
        blocks.push({ kind: "user", rowId: row.id, showName });
        if (!showName || footerless || follows) {
          plans.set(row.id, {
            ...SHOW_PLAN,
            ...(footerless ? { footer: "none" as const } : {}),
            ...(showName ? {} : { showName: false as const }),
            ...(follows ? { continues: true as const } : {}),
          });
        }
      } else {
        blocks.push({ kind: "other", rowId: row.id });
      }
      opening = cls.kind === "user" ? turnNumbersOf(row) : [];
      return;
    }
    if (draft && !continues(draft, row, cls)) close();
    if (!draft) {
      const opened = opening.length > 0 ? opening : cls.kind === "team" && !cls.outgoing ? turnNumbersOf(row) : [];
      draft = { authorKey: null, pieces: [], exchange: NO_EXCHANGE, opened };
      opening = [];
    }
    if (cls.kind === "reply") draft.authorKey ??= cls.authorKey;
    draft.pieces.push({ row, cls });
    draft.exchange = nextExchange(draft.exchange, cls);
  });
  close();

  if (rule.tally === "none") {
    return { mode, namesNeeded, blocks, runs: [], plans };
  }

  // The messages between agents, by where they arrived, once every row's own plan is known.
  const stands = rows.map((row, index) => runStandOf(row, classes[index], plans.get(row.id)));
  const laid = layOutRuns(rows, classes, stands, ctx.ownAgentId, ctx.open);
  for (const [rowId, plan] of laid.cards) plans.set(rowId, plan);
  for (const [rowId, chip] of laid.chips) plans.set(rowId, { ...(plans.get(rowId) ?? SHOW_PLAN), chip });
  return { mode, namesNeeded, blocks, runs: laid.runs, plans };
}

export function planOf(layout: ThreadLayout, rowId: string): RowPlan {
  return layout.plans.get(rowId) ?? SHOW_PLAN;
}
