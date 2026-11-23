/**
 * What the thread draws around an agent's messages: the rows and the mode in, blocks out. A pure function of its
 * input: no React, no clock. The components draw what it says and decide nothing; each mode is a row of one table
 * (`mode-rules.ts`).
 *
 * A turn is a run of rows by one author: replies, the messages between agents they sent and received, and the rows
 * drawn as nothing. The operator's own row, a row that is not part of the conversation, and a reply of another author
 * (a failed attempt, an imported or scheduled reply, a voice line included) end it. Adjacency is the rule: the turn
 * number the transcript stamps on a reply is only a check (`continues`, `turn-stamp.ts`), so the live reply (no seq
 * yet) and a team-chat preview (no seq) fall in by position. The layout reads what the thread holds and dedupes nothing: a duplicated tail is a turn
 * with one piece more, never a second stack of footers.
 */
import { classifyRow, turnNumbersOf, type RowClass } from "./classify-row";
import { MODE_RULES } from "./mode-rules";
import { threadHasOtherParticipant } from "./names";
import { drawTurn, type DraftPiece } from "./turn-block";
import { nextExchange, type Exchange } from "./turn-stamp";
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
    footer: sumTurnFooter([row], row.id),
    team: null,
  };
}

type Draft = { authorKey: string | null; pieces: DraftPiece[]; exchange: Exchange };

/**
 * Whether a reply continues the turn: the same author and, where the transcript stamped it and the turn's last reply,
 * the same turn. The stamp is only a check, and not on the reply to a message the agent asked for (`turn-stamp.ts`):
 * a message between agents between two replies does not let replies of different turns join, unless it is the answer
 * to the agent's own. Adjacency decides everything else.
 */
function continues(draft: Draft, row: LayoutRow, authorKey: string): boolean {
  if (draft.authorKey !== null && draft.authorKey !== authorKey) return false;
  if (draft.exchange === "answered") return true;
  const before = [...draft.pieces].reverse().find((piece) => piece.cls.kind === "reply");
  if (!before) return true;
  const was = turnNumbersOf(before.row);
  const now = turnNumbersOf(row);
  return was.length === 0 || now.length === 0 || now.some((turnNo) => was.includes(turnNo));
}

export function buildThreadLayout(rows: readonly LayoutRow[], ctx: LayoutContext): ThreadLayout {
  const mode = ctx.exempt ? "show" : ctx.mode;
  const classes = rows.map((row) => classifyRow(row, ctx.ownAgentId));
  if (!MODE_RULES[mode].aggregate) {
    return { mode, namesNeeded: true, blocks: rows.map((row, index) => showBlock(row, classes[index])), plans: NO_PLANS };
  }

  const blocks: ThreadBlock[] = [];
  const plans = new Map<string, RowPlan>();
  // Names: counted over every row, so they do not come and go as the thread scrolls, and kept once they have shown.
  const namesNeeded =
    !MODE_RULES[mode].hideObviousNames || ctx.namesSticky === true || threadHasOtherParticipant(rows, classes, ctx.ownAgentId);
  let draft: Draft | null = null;
  const close = () => {
    if (!draft) return;
    const id = draft.pieces[0].row.id;
    const done = drawTurn(draft.pieces, draft.authorKey ?? `agent:${ctx.ownAgentId ?? ""}`, ctx.ownAgentId, {
      open: ctx.open?.has(id) ?? false,
      namesNeeded,
    });
    blocks.push(done.block);
    for (const [rowId, plan] of done.plans) plans.set(rowId, plan);
    draft = null;
  };

  rows.forEach((row, index) => {
    const cls = classes[index];
    if (cls.kind === "user" || cls.kind === "other" || (cls.kind === "quiet" && !draft)) {
      close();
      if (cls.kind === "user") {
        blocks.push({ kind: "user", rowId: row.id, showName: namesNeeded });
        if (!namesNeeded) plans.set(row.id, { ...SHOW_PLAN, showName: false });
      } else {
        blocks.push({ kind: "other", rowId: row.id });
      }
      return;
    }
    if (cls.kind === "reply" && draft && !continues(draft, row, cls.authorKey)) close();
    draft ??= { authorKey: null, pieces: [], exchange: "none" };
    if (cls.kind === "reply") draft.authorKey ??= cls.authorKey;
    draft.pieces.push({ row, cls });
    draft.exchange = nextExchange(draft.exchange, cls);
  });
  close();
  return { mode, namesNeeded, blocks, plans };
}

export function planOf(layout: ThreadLayout, rowId: string): RowPlan {
  return layout.plans.get(rowId) ?? SHOW_PLAN;
}
