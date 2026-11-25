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
 */
import { classifyRow, hasNoticeAfter, turnNumbersOf, type RowClass } from "./classify-row";
import { MODE_RULES } from "./mode-rules";
import { isOperatorBubble, threadHasOtherParticipant } from "./names";
import { drawTurn, type DraftPiece } from "./turn-block";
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
    runs: [],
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
  // The operator's own bubbles that follow each other read as one: the name and avatar on the first, the footer on the last.
  const merge = MODE_RULES[mode].mergeSender;
  const continuesAbove = rows.map(
    (row, index) =>
      merge &&
      index > 0 &&
      isOperatorBubble(row) &&
      classes[index].kind === "user" &&
      isOperatorBubble(rows[index - 1]) &&
      classes[index - 1].kind === "user" &&
      !hasNoticeAfter(rows[index - 1]),
  );
  let draft: Draft | null = null;
  /** The turns the operator's last row carried, for the block that follows it. */
  let opening: readonly number[] = [];
  /** The row whose footer stands just above whatever comes next, which a chip for the messages between agents sits beside. */
  let host: string | null = null;
  const close = () => {
    if (!draft) return;
    const done = drawTurn(draft.pieces, draft.authorKey ?? `agent:${ctx.ownAgentId ?? ""}`, ctx.ownAgentId, {
      open: ctx.open,
      namesNeeded,
      hostBefore: host,
    });
    blocks.push(done.block);
    for (const [rowId, plan] of done.plans) plans.set(rowId, plan);
    // A chip may stand beside a row of an earlier turn, or the operator's own bubble above this one.
    for (const [rowId, chip] of done.chips) plans.set(rowId, { ...(plans.get(rowId) ?? SHOW_PLAN), chip });
    host = done.host;
    draft = null;
  };

  rows.forEach((row, index) => {
    const cls = classes[index];
    if (cls.kind === "user" || cls.kind === "other" || (cls.kind === "quiet" && !draft)) {
      close();
      if (cls.kind === "user") {
        const continues = continuesAbove[index];
        const showName = namesNeeded && !continues;
        blocks.push({ kind: "user", rowId: row.id, showName });
        // The footer stands under the last bubble of a group only.
        const footerless = continuesAbove[index + 1] === true;
        if (!showName || footerless || continues) {
          plans.set(row.id, {
            ...SHOW_PLAN,
            ...(footerless ? { footer: "none" as const } : {}),
            ...(showName ? {} : { showName: false as const }),
            ...(continues ? { continues: true as const } : {}),
          });
        }
        host = isOperatorBubble(row) ? row.id : null;
      } else {
        blocks.push({ kind: "other", rowId: row.id });
        // A row drawn as nothing stands between nothing and nothing; anything else drawn ends what stood above.
        if (cls.kind === "other") host = null;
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
  return { mode, namesNeeded, blocks, plans };
}

export function planOf(layout: ThreadLayout, rowId: string): RowPlan {
  return layout.plans.get(rowId) ?? SHOW_PLAN;
}
