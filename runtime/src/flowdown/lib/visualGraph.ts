import type { ParsedFlow, FlowStep, FlowInput, FlowRequirement, FlowAssumption } from "./types.js";

// ---------------------------------------------------------------------------
// Visualiser graph
// ---------------------------------------------------------------------------
//
// Transforms a ParsedFlow into a graph of CARDS and LINES. Each card holds
// the raw markdown text of one body block (prose, IF condition, branch
// item, error handler, etc). Lines connect cards into the execution graph.
//
// Every card renders the same way visually (uniform rectangle with
// inline-highlighted markdown inside). The `kind` field is metadata the
// renderer MAY use for subtle styling cues (e.g. amber border for IF,
// red for error) but shape + size are always the same. The Flowdown spec
// treats a flow as a flowchart, so the visual units are the cards
// (blocks), not the steps themselves. Steps survive only as groups
// (dashed outlines with the step name as a label).
//
// Design principles:
//   - Pure function. No DOM, no React. Shareable with the linter, the
//     engine, tests, debug tools.
//   - Stable card IDs: `s<stepIndex>:l<line>`. Re-parses produce the same
//     IDs for the same lines so diff/flash/hit-test can correlate.
//   - Lines are data-only: `{ from, to, kind, label? }`. No geometry.
//     Layout and rendering happen elsewhere.
//   - Every card belongs to exactly one step group. Step groups expose
//     entry/exit cards so cross-step connectors know where to attach.
//
// What's NOT modelled here:
//   - Run state (that's on top as a separate layer -- see the engine)
//   - Layout positions (that's useVisualGraphLayout)
//   - Rendering (that's FlowGraphCanvas + FlowCard)

export type FlowCardKind =
  | "prose" // Plain text paragraph (may contain inline keyword chips)
  | "list" // Bare bullet list, no surrounding IF/ELSE
  | "if" // IF / ELSE IF condition line
  | "else" // Bare ELSE marker
  | "branch-item" // A list item inside an IF / ELSE IF / ELSE
  | "error" // `> **ON ERROR:** ...` handler
  | "timeout"; // `- **ON TIMEOUT:** ...` handler

export interface FlowCard {
  /** Stable across re-parses: `s<stepIndex>:l<line>`. */
  id: string;
  /** Name of the step this card lives inside. */
  stepName: string;
  /** 0-based doc-order index of the step. */
  stepIndex: number;
  /** 1-based line number of the card's first line in the source file. */
  line: number;
  /** Raw markdown text of the block -- rendered verbatim via the
   *  inline keyword highlighter at the UI layer. */
  text: string;
  /** Metadata only. All cards render the same shape; `kind` is available
   *  for subtle colour accents or filter/search in debug views. */
  kind: FlowCardKind;
  /** If this card is a branch-item, the id of its parent `if` / `else`
   *  card. Useful for the layout to cluster children under their
   *  decision. */
  parentId?: string;
  /** Indent level of the block in the source (0 at top, +1 per list
   *  nesting). Keeps the layout engine's branch-nesting maths simple. */
  indent: number;
}

export type FlowLineKind =
  | "sequential" // Next card in execution order (within or across steps)
  | "branch" // Decision (`if`/`else if`/`else`) to its first child
  | "goto-forward" // Explicit **GOTO** to a later step's entry
  | "goto-backward" // Explicit **GOTO** to an earlier step's entry (loop)
  | "error" // Step's main flow -> `on error` handler (dashed)
  | "timeout"; // WAIT -> its `on timeout` handler (dashed)

export interface FlowLine {
  id: string;
  /** Source card id. */
  from: string;
  /** Target card id. */
  to: string;
  kind: FlowLineKind;
  /** Optional edge label (rendered near the arrow). E.g. the IF
   *  condition text for a branch line, or "else" for the fallback. */
  label?: string;
}

export interface FlowStepGroup {
  stepName: string;
  stepIndex: number;
  line: number;
  /** All card ids in this step, in document order. */
  cardIds: string[];
  /** First card the group exposes as an incoming target (normally the
   *  first card in cardIds, or a sub-entry if the step has a hint/notes
   *  preamble we choose to skip). */
  entryId: string | null;
  /** Cards that have outgoing edges leaving the group (to other steps
   *  or to a terminal). The layout uses these to decide where to anchor
   *  step-to-step connectors. */
  exitIds: string[];
}

export interface FlowGraph {
  flowName: string;
  description: string;
  trigger: string;
  inputs: FlowInput[];
  requires: FlowRequirement[];
  assumptions: FlowAssumption[];
  onFlowError: string;
  cards: FlowCard[];
  lines: FlowLine[];
  stepGroups: FlowStepGroup[];
  /** Convenience: step name -> step group. Lowercased key. */
  stepByName: Map<string, FlowStepGroup>;
  /** Convenience: card id -> card. */
  cardById: Map<string, FlowCard>;
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

/**
 * Build the visualiser graph from a parsed flow. Pure; no side effects.
 */
export function buildVisualGraph(flow: ParsedFlow): FlowGraph {
  const cards: FlowCard[] = [];
  const lines: FlowLine[] = [];
  const stepGroups: FlowStepGroup[] = [];
  const stepByName = new Map<string, FlowStepGroup>();

  // ---- Pass 1: extract cards per step ----
  for (const step of flow.steps) {
    const rawCards = extractCardsForStep(step);
    // Merge sibling branch bullets BEFORE collapseSimpleIfs so a
    // multi-bullet IF body whose actions are uniform (no nested
    // branching) still gets the single-child collapse.
    const afterMergedBranches = mergeSequentialBranchItems(rawCards);
    const afterIfs = collapseSimpleIfs(afterMergedBranches);
    const afterElse = collapseElseWithSingleChild(afterIfs);
    const afterAskWait = foldAskOperatorWait(afterElse);
    const stepCards = inlineHandlers(afterAskWait);
    cards.push(...stepCards);

    const group: FlowStepGroup = {
      stepName: step.name,
      stepIndex: step.index,
      line: step.lineStart,
      cardIds: stepCards.map((c) => c.id),
      entryId: stepCards.length > 0 ? stepCards[0].id : null,
      exitIds: [],
    };
    stepGroups.push(group);
    stepByName.set(step.name.toLowerCase().trim(), group);
  }

  const cardById = new Map<string, FlowCard>();
  for (const c of cards) {
    cardById.set(c.id, c);
  }

  // ---- Pass 2: wire lines ----
  //
  // Walking is done per-step. Within a step, cards flow in document order
  // with branching for IF / ELSE / ELSE IF. Step-to-step wiring uses the
  // last "main flow" card of step N to the entry card of step N+1 unless
  // the step exits via GOTO / STOP / RETURN.
  for (let si = 0; si < flow.steps.length; si++) {
    const step = flow.steps[si];
    const group = stepGroups[si];
    if (group.cardIds.length === 0) {
      continue;
    }

    wireLinesForStep(step, group, cards, cardById, lines);

    // Step-to-step sequential edge. Owned by the last "main flow" card
    // of the step (not error-handler cards, which have their own edges).
    const mainExit = findMainExit(group, cards, cardById);
    if (mainExit && !mainExitTerminates(mainExit, cardById, cards, group)) {
      const nextStep = flow.steps[si + 1];
      if (nextStep) {
        const nextGroup = stepByName.get(nextStep.name.toLowerCase().trim());
        if (nextGroup?.entryId) {
          lines.push(sequentialLine(mainExit.id, nextGroup.entryId));
          group.exitIds.push(mainExit.id);
        }
      }
    }
  }

  return {
    flowName: flow.name,
    description: flow.description,
    trigger: flow.trigger,
    inputs: flow.inputs,
    requires: flow.requires ?? [],
    assumptions: flow.assumptions ?? [],
    onFlowError: flow.onFlowError,
    cards,
    lines,
    stepGroups,
    stepByName,
    cardById,
  };
}

// ---------------------------------------------------------------------------
// Per-step card extraction
// ---------------------------------------------------------------------------

function extractCardsForStep(step: FlowStep): FlowCard[] {
  const out: FlowCard[] = [];
  const lines = step.bodyLines;
  let i = 0;
  let activeBranch: string | undefined = undefined; // parentId for branch-items

  while (i < lines.length) {
    const bl = lines[i];
    const raw = bl.text;
    const trimmed = raw.trim();

    // Blank line -- skip, closes any active branch grouping
    if (!trimmed) {
      activeBranch = undefined;
      i++;
      continue;
    }

    // Advisory blockquotes (Hint / Skills / Notes) -- parser already
    // extracted these to step.hint / step.contextSkills / step.notes.
    // We don't emit cards for them; they're step-level metadata shown
    // elsewhere (step group label, detail panel).
    if (/^>\s*(?:\*\*)?(?:Hint|Skills|Notes)\b/i.test(trimmed)) {
      while (i < lines.length && lines[i].text.trim().startsWith(">")) {
        i++;
      }
      activeBranch = undefined;
      continue;
    }

    // ON ERROR / ON TIMEOUT blockquotes -- card with the full handler text
    if (/^>\s*(?:\*\*)?ON\s+ERROR:/i.test(trimmed)) {
      const { text, endIdx } = collectBlockquote(lines, i);
      out.push(mkCard(step, bl.lineNum, text, "error", 0));
      i = endIdx;
      activeBranch = undefined;
      continue;
    }

    // IF / ELSE IF condition
    if (/^\*\*(IF|ELSE\s+IF)\*\*/i.test(trimmed)) {
      const card = mkCard(step, bl.lineNum, trimmed, "if", 0);
      out.push(card);
      activeBranch = card.id;
      i++;
      continue;
    }

    // Bare ELSE
    if (/^\*\*ELSE\*\*\s*$/i.test(trimmed)) {
      const card = mkCard(step, bl.lineNum, trimmed, "else", 0);
      out.push(card);
      activeBranch = card.id;
      i++;
      continue;
    }

    // List item: branch-item if we have an active branch (under IF /
    // ELSE / ELSE IF -- bullets carry decision semantics there). At
    // step level (no active branch) bullets are just descriptive
    // prose, so we let collectProse absorb them along with surrounding
    // narrative -- no separate "list" card.
    if (trimmed.startsWith("- ")) {
      if (activeBranch) {
        // Branch child -- one card per list item, carrying the parent id.
        // Collect multi-line content (indented continuations) into this
        // single card's text.
        const { text, endIdx } = collectListItem(lines, i);
        const card = mkCard(step, bl.lineNum, text, "branch-item", 1);
        card.parentId = activeBranch;
        out.push(card);

        // Check for `- **ON TIMEOUT:** ...` timeout handler inside a
        // WAIT's list. Mark as timeout kind so the layout / renderer
        // can style + route it separately. Still a branch-item by
        // structure.
        if (/^-\s+\*\*ON\s+TIMEOUT:\*\*/i.test(trimmed)) {
          card.kind = "timeout";
        }

        i = endIdx;
        continue;
      }
      // Top-level bullet: fall through to prose handling below so the
      // bullet (and any neighbouring prose) ends up in a single card.
    }

    // Prose: accumulate until blank / list / IF / ELSE / blockquote
    const { text, endIdx } = collectProse(lines, i);
    out.push(mkCard(step, bl.lineNum, text, "prose", 0));
    i = endIdx;
    activeBranch = undefined;
  }

  return out;
}

/**
 * Collapse "simple" IF cards into their single branch body.
 *
 * Pattern: an `if` card with exactly one `branch-item` child and no
 * following `else` / `else if`. The branch-item text is inlined into the IF
 * card's text with a leading `→` so keyword highlighting (GOTO, RETURN,
 * STOP) still renders inline. The branch-item card is then removed, which
 * also eliminates the short dashed line that used to connect them.
 *
 * Multi-branch IFs, IF/ELSE pairs, and multi-action branches are left alone.
 */
function collapseSimpleIfs(cards: FlowCard[]): FlowCard[] {
  const drop = new Set<string>();
  for (let i = 0; i < cards.length; i++) {
    const ifCard = cards[i];
    if (ifCard.kind !== "if") {
      continue;
    }

    // Find all branch-items that hang off this IF.
    const children = cards.filter((c) => c.kind === "branch-item" && c.parentId === ifCard.id);
    if (children.length !== 1) {
      continue;
    }
    const child = children[0];

    // If the next non-child card is an ELSE / ELSE IF that pairs with this
    // IF, don't collapse -- the user wants to see both sides.
    const after = cards.slice(i + 1);
    const nextPeer = after.find((c) => c.kind === "else" || c.kind === "if");
    if (nextPeer && nextPeer.kind === "else" && nextPeer.line - ifCard.line < 8) {
      continue;
    }

    // Skip if the branch body is long (multiple meaningful lines): a compound
    // action still reads better as its own card.
    const bodyLines = child.text
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (bodyLines.length > 2) {
      continue;
    }

    // Inline: IF condition \n → body (strip the leading `- ` off the bullet)
    const bodyText = child.text.replace(/^-\s+/, "").trim();
    ifCard.text = `${ifCard.text}\n→ ${bodyText}`;
    drop.add(child.id);
  }
  if (drop.size === 0) {
    return cards;
  }
  return cards.filter((c) => !drop.has(c.id));
}

/**
 * Collapse a bare `else` card and its branch-item children into a single
 * card. The ELSE keyword alone is just a label; rendering it separately
 * leaves a floating "ELSE" card that reads as orphaned. Merged form:
 *
 *   ELSE
 *   → action 1
 *   → action 2
 *
 * Bails out if the combined text is very long (keep the per-bullet layout
 * for multi-paragraph ELSE bodies).
 */
function collapseElseWithSingleChild(cards: FlowCard[]): FlowCard[] {
  const MAX_COMBINED_CHARS = 400;
  const drop = new Set<string>();
  for (const elseCard of cards) {
    if (elseCard.kind !== "else") {
      continue;
    }
    const children = cards.filter((c) => c.kind === "branch-item" && c.parentId === elseCard.id);
    if (children.length === 0) {
      continue;
    }
    const bodies = children.map((c) => c.text.replace(/^-\s+/, "").trim());
    const combined = bodies.join("\n");
    if (combined.length > MAX_COMBINED_CHARS) {
      continue;
    }
    elseCard.text = `${elseCard.text}\n${bodies.map((b) => `→ ${b}`).join("\n")}`;
    for (const c of children) {
      drop.add(c.id);
    }
  }
  if (drop.size === 0) {
    return cards;
  }
  return cards.filter((c) => !drop.has(c.id));
}

/**
 * Merge consecutive `branch-item` cards that share a parent into one
 * card. Each `- bullet` under an IF/ELSE becomes a separate branch-item
 * by default, which means a branch with three sequential bullets
 * renders as three cards stacked under the parent. Without nested
 * branching there's nothing decision-shaped to keep them apart, so
 * collapse them into a single card whose text is the bullets joined.
 *
 * Skipped when a branch-item contains a nested IF / ELSE IF / ELSE
 * keyword in its body -- that's a real decision point and deserves its
 * own card so the line-routing can hang structure off it.
 */
function mergeSequentialBranchItems(cards: FlowCard[]): FlowCard[] {
  if (cards.length === 0) {
    return cards;
  }
  const drop = new Set<string>();
  // Group children by parent id, preserving document order.
  const childrenByParent = new Map<string, FlowCard[]>();
  for (const c of cards) {
    if (c.kind !== "branch-item" || !c.parentId) {
      continue;
    }
    const arr = childrenByParent.get(c.parentId);
    if (arr) {
      arr.push(c);
    } else {
      childrenByParent.set(c.parentId, [c]);
    }
  }
  for (const [, children] of childrenByParent) {
    if (children.length < 2) {
      continue;
    }
    // Skip the whole group if any child carries a nested decision.
    const hasNestedDecision = children.some((c) => /\*\*(IF|ELSE\s+IF|ELSE)\*\*/i.test(c.text));
    if (hasNestedDecision) {
      continue;
    }
    const head = children[0];
    for (let i = 1; i < children.length; i++) {
      head.text = `${head.text}\n${children[i].text}`;
      drop.add(children[i].id);
    }
  }
  return drop.size === 0 ? cards : cards.filter((c) => !drop.has(c.id));
}

/**
 * Fold an `ASK OPERATOR` card together with the immediately-following
 * `WAIT` card. The Flowdown spec mandates this pairing (ASK OPERATOR
 * always pairs with WAIT + ON TIMEOUT), so they're one logical unit:
 * "ask the operator and pause for the answer". Two cards split that
 * unit visually for no benefit.
 *
 * Only fires when the WAIT directly follows the ASK OPERATOR in the
 * step's main flow (skipping over any error / timeout cards in
 * between, since those are handler decoration). Branching between the
 * two would mean we'd be folding across a decision boundary, which we
 * never want.
 */
function foldAskOperatorWait(cards: FlowCard[]): FlowCard[] {
  if (cards.length === 0) {
    return cards;
  }
  const drop = new Set<string>();
  for (let i = 0; i < cards.length; i++) {
    const ask = cards[i];
    if (ask.kind === "branch-item" || ask.kind === "error" || ask.kind === "timeout") {
      continue;
    }
    if (!/^\*\*ASK\s+OPERATOR\b/i.test(ask.text.trim())) {
      continue;
    }
    for (let j = i + 1; j < cards.length; j++) {
      const next = cards[j];
      if (next.kind === "error" || next.kind === "timeout") {
        continue;
      }
      if (next.kind === "branch-item") {
        break;
      }
      if (next.kind === "if" || next.kind === "else") {
        break;
      }
      if (/^\*\*WAIT\b/i.test(next.text.trim())) {
        ask.text = `${ask.text.trim()}\n${next.text.trim()}`;
        drop.add(next.id);
      }
      break;
    }
  }
  return drop.size === 0 ? cards : cards.filter((c) => !drop.has(c.id));
}

/**
 * Inline `error` and `timeout` handler cards into the step entry card.
 *
 * ON ERROR / ON TIMEOUT handlers are always attached to a specific action
 * (usually the step entry). Rendering them as separate cards with a dashed
 * connector visually widens every step that has error-handling -- the top
 * row of a flow with error handlers can end up 4+ cards wide. Since the
 * handler is always a short blockquote attached to one action, it reads
 * better inlined into the source card's text.
 *
 * GOTOs inside the handler still resolve correctly: `findCardForLine` maps
 * handler lines back to the source card once the handler card is gone.
 */
function inlineHandlers(cards: FlowCard[]): FlowCard[] {
  if (cards.length === 0) {
    return cards;
  }
  const drop = new Set<string>();

  // Step entry = first non-handler card. Handlers attach to it.
  const entry = cards.find((c) => c.kind !== "error" && c.kind !== "timeout");
  if (!entry) {
    return cards;
  }

  for (const card of cards) {
    if (card.kind !== "error" && card.kind !== "timeout") {
      continue;
    }
    // Inline the handler's text onto the entry with a visual separator.
    const body = card.text.replace(/^>\s*/gm, "").trim();
    entry.text = `${entry.text}\n↳ ${body}`;
    drop.add(card.id);
  }

  if (drop.size === 0) {
    return cards;
  }
  return cards.filter((c) => !drop.has(c.id));
}

function mkCard(step: FlowStep, line: number, text: string, kind: FlowCardKind, indent: number): FlowCard {
  return {
    id: `s${step.index}:l${line}`,
    stepName: step.name,
    stepIndex: step.index,
    line,
    text: text.trim(),
    kind,
    indent,
  };
}

// ---------------------------------------------------------------------------
// Collectors -- pure, return the text of the block + the next unread index
// ---------------------------------------------------------------------------

type Collected = { text: string; endIdx: number };

function collectBlockquote(lines: { text: string; lineNum: number }[], start: number): Collected {
  const parts: string[] = [];
  let i = start;
  while (i < lines.length && lines[i].text.trim().startsWith(">")) {
    parts.push(lines[i].text.trim().replace(/^>\s?/, ""));
    i++;
  }
  return { text: parts.join("\n"), endIdx: i };
}

function collectListItem(lines: { text: string; lineNum: number }[], start: number): Collected {
  const first = lines[start].text.trim();
  const parts: string[] = [first.slice(2).trim()];
  let i = start + 1;
  // Indented continuations and nested bullets extend this item
  while (i < lines.length) {
    const raw = lines[i].text;
    const trimmed = raw.trim();
    if (!trimmed) {
      break;
    }
    const indent = raw.search(/\S/);
    // A new top-level bullet (indent 0) ends this item
    if (indent === 0 && trimmed.startsWith("- ")) {
      break;
    }
    // IF/ELSE/blockquote at any indent ends this item
    if (/^\*\*(IF|ELSE\s+IF|ELSE)\*\*/i.test(trimmed)) {
      break;
    }
    if (trimmed.startsWith(">")) {
      break;
    }
    // Indented continuations join as a new line
    if (indent >= 2) {
      if (trimmed.startsWith("- ")) {
        parts.push(trimmed);
      } else {
        parts.push(trimmed);
      }
      i++;
      continue;
    }
    // Anything else ends the item
    break;
  }
  return { text: parts.join("\n"), endIdx: i };
}

function collectBareList(lines: { text: string; lineNum: number }[], start: number): Collected {
  const parts: string[] = [];
  let i = start;
  while (i < lines.length && lines[i].text.trim().startsWith("- ")) {
    parts.push(lines[i].text.trim());
    i++;
  }
  return { text: parts.join("\n"), endIdx: i };
}

/**
 * True when a line starts with a bolded Flowdown keyword that should
 * break it out of a prose card. Keeps narrative paragraphs glued
 * together while still splitting RUN FLOW / RUN JOB / RUN SCRIPT /
 * RETURN / STOP / GOTO / WAIT / ASK OPERATOR / RETRY into their own
 * cards.
 *
 * RUN SKILL is intentionally NOT a break: a skill is just the
 * agent-side mechanism for executing the surrounding step, not a
 * navigable target, so it reads better as an inline chip on the parent
 * card. The highlighter renders the chip; the parser keeps the line
 * inside the surrounding prose.
 *
 * IF / ELSE / ELSE IF have a separate explicit branch in the caller,
 * but we include them here so this helper is self-sufficient if reused.
 */
const FLOWDOWN_KEYWORD_RE =
  /^\*\*(IF|ELSE\s+IF|ELSE|GOTO|STOP|RETURN|RUN\s+(FLOW|JOB|SCRIPT)|WAIT|ASK\s+OPERATOR|RETRY|ON\s+(ERROR|TIMEOUT))\b/i;
function isFlowdownKeywordLine(trimmed: string): boolean {
  return FLOWDOWN_KEYWORD_RE.test(trimmed);
}

function collectProse(lines: { text: string; lineNum: number }[], start: number): Collected {
  const first = lines[start].text.trim();
  const parts: string[] = [first];
  let i = start + 1;
  // Treat fenced code blocks as opaque: once opened, swallow every line
  // (including blanks and list items) until the closing fence. Prevents
  // templates embedded in prose from being chopped into separate cards.
  let inFence = first.startsWith("```");
  while (i < lines.length) {
    const raw = lines[i].text;
    const trimmed = raw.trim();
    if (inFence) {
      parts.push(raw);
      i++;
      if (/^```\s*$/.test(trimmed)) {
        inFence = false;
      }
      continue;
    }
    if (!trimmed) {
      // Blank line: only end the prose card if what follows is a real
      // Flowdown command or structural element. Pure prose paragraphs
      // separated by blank lines should stay in the same card so the
      // visualiser doesn't shred narrative steps into orphan boxes.
      let j = i + 1;
      while (j < lines.length && !lines[j].text.trim()) {
        j++;
      }
      if (j >= lines.length) {
        break;
      }
      const nextLine = lines[j].text.trim();
      // Code fence -- absorb the upcoming fence into this card (legacy).
      if (nextLine.startsWith("```")) {
        parts.push("");
        i = j;
        continue;
      }
      // Structural breaks: blockquote handlers, IF/ELSE/ELSE IF, and
      // any bolded Flowdown keyword. Bare `- ` bullets at step level
      // are NOT a break -- they read as part of the surrounding prose.
      if (nextLine.startsWith(">")) {
        break;
      }
      if (isFlowdownKeywordLine(nextLine)) {
        break;
      }
      // Otherwise it's another prose paragraph -- merge it in.
      parts.push("");
      i = j;
      continue;
    }
    if (trimmed.startsWith(">")) {
      break;
    }
    // Top-level `- bullet` lines stay in prose -- no break here. (Branch
    // bullets under IF/ELSE never reach collectProse; the caller routes
    // them to the branch-item handler first.)
    if (/^\*\*(IF|ELSE\s+IF|ELSE)\*\*/i.test(trimmed)) {
      break;
    }
    if (isFlowdownKeywordLine(trimmed)) {
      break;
    }
    if (trimmed.startsWith("```")) {
      inFence = true;
      parts.push(raw);
      i++;
      continue;
    }
    parts.push(trimmed);
    i++;
  }
  return { text: parts.join("\n"), endIdx: i };
}

// ---------------------------------------------------------------------------
// Line wiring
// ---------------------------------------------------------------------------

function wireLinesForStep(
  step: FlowStep,
  group: FlowStepGroup,
  allCards: FlowCard[],
  cardById: Map<string, FlowCard>,
  outLines: FlowLine[],
): void {
  const stepCards = group.cardIds.map((id) => cardById.get(id)!);

  // Sequential edges between adjacent "main flow" cards. Skip error/timeout
  // handler cards (they dock off the side via their own edge kind), and
  // skip branch-items (they're wired from their decision parent and either
  // to each other or out via GOTO).
  let prev: FlowCard | undefined;
  for (const card of stepCards) {
    if (card.kind === "error" || card.kind === "timeout") {
      // Error edge: step entry -> error handler. Drawn dashed.
      if (group.entryId) {
        outLines.push({
          id: `${group.entryId}->${card.id}:error`,
          from: group.entryId,
          to: card.id,
          kind: card.kind === "error" ? "error" : "timeout",
        });
      }
      continue;
    }
    if (card.kind === "branch-item") {
      continue;
    }

    if (prev) {
      outLines.push(sequentialLine(prev.id, card.id));
    }
    prev = card;
  }

  // Decision edges: each IF / ELSE card -> its branch children.
  // Branch children of the same decision are also linked sequentially
  // to each other (multi-action branches).
  for (const card of stepCards) {
    if (card.kind !== "if" && card.kind !== "else") {
      continue;
    }
    const children = stepCards.filter((c) => c.kind === "branch-item" && c.parentId === card.id);
    if (children.length === 0) {
      continue;
    }
    outLines.push({
      id: `${card.id}->${children[0].id}:branch`,
      from: card.id,
      to: children[0].id,
      kind: "branch",
      label: card.kind === "else" ? "else" : extractIfCondition(card.text),
    });
    for (let i = 1; i < children.length; i++) {
      outLines.push(sequentialLine(children[i - 1].id, children[i].id));
    }
  }

  // GOTO edges: scan keywords to find GOTOs + originating card by line
  for (const g of step.keywords.GOTO) {
    const target = (g.target || "").trim();
    if (!target) {
      continue;
    }
    const fromCard = findCardForLine(stepCards, g.line);
    if (!fromCard) {
      continue;
    }
    const targetGroup = findStepGroupByName(allCards, target);
    if (!targetGroup?.entryId) {
      continue;
    }
    const isForward = targetGroup.stepIndex > step.index;
    outLines.push({
      id: `${fromCard.id}->${targetGroup.entryId}:goto:${g.line}`,
      from: fromCard.id,
      to: targetGroup.entryId,
      kind: isForward ? "goto-forward" : "goto-backward",
    });
  }
}

function sequentialLine(from: string, to: string): FlowLine {
  return { id: `${from}->${to}:seq`, from, to, kind: "sequential" };
}

function extractIfCondition(text: string): string {
  return text
    .replace(/^\*\*(IF|ELSE\s+IF)\*\*\s*/i, "")
    .trim()
    .slice(0, 60);
}

/**
 * Find the card whose line range contains `line`. Falls back to the last
 * main-flow card in the step if the exact line isn't owned by any card
 * (e.g. a GOTO line in a multi-line branch item is on a different line
 * than the card header).
 */
function findCardForLine(stepCards: FlowCard[], line: number): FlowCard | null {
  // Find the card with the largest `line` <= target
  let best: FlowCard | null = null;
  for (const c of stepCards) {
    if (c.line <= line && (!best || c.line > best.line)) {
      best = c;
    }
  }
  return best;
}

function findStepGroupByName(allCards: FlowCard[], name: string): FlowStepGroup | null {
  const needle = name.toLowerCase().trim();
  // Small linear scan -- step count is always small
  for (const c of allCards) {
    if (c.stepName.toLowerCase().trim() === needle) {
      // Reconstruct a minimal group view (we only need stepIndex + entryId)
      return {
        stepName: c.stepName,
        stepIndex: c.stepIndex,
        line: c.line,
        cardIds: [c.id],
        entryId: c.id,
        exitIds: [],
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Step-exit detection
// ---------------------------------------------------------------------------

function findMainExit(group: FlowStepGroup, _allCards: FlowCard[], cardById: Map<string, FlowCard>): FlowCard | null {
  // The last non-error, non-timeout, non-branch-item card in the step.
  // This is the card whose sequential flow (if any) leaves the step.
  for (let i = group.cardIds.length - 1; i >= 0; i--) {
    const c = cardById.get(group.cardIds[i]);
    if (!c) {
      continue;
    }
    if (c.kind === "error" || c.kind === "timeout") {
      continue;
    }
    if (c.kind === "branch-item") {
      continue;
    }
    return c;
  }
  return null;
}

/**
 * Strip inlined error / timeout handler content from a card's text. After
 * `inlineHandlers` runs, a step-entry card's text can look like:
 *
 *   **RUN FLOW:** sub
 *   ↳ **ON ERROR:** record and **STOP**
 *
 * When we scan the text for main-flow terminators (STOP / RETURN / GOTO)
 * we MUST exclude the handler section -- otherwise a `**STOP**` inside
 * `> **ON ERROR:**` looks like a main-flow STOP and the visualiser
 * wrongly treats the step as terminating, suppressing the sequential
 * edge to the next step. Same rule the runtime's `flow-step.ts` applies
 * via the parser's `blockquote` flag; here we do it by text split.
 */
function stripInlinedHandlers(text: string): string {
  const idx = text.indexOf("\n↳ ");
  return idx < 0 ? text : text.slice(0, idx);
}

function mainExitTerminates(
  exit: FlowCard,
  cardById: Map<string, FlowCard>,
  _allCards: FlowCard[],
  group: FlowStepGroup,
): boolean {
  const t = stripInlinedHandlers(exit.text);
  const hasTerminatorText = /\*\*(STOP|RETURN)\*\*/.test(t) || /\*\*GOTO\*\*/.test(t);

  // Plain prose / list / run-script cards: the text alone tells us.
  if (exit.kind !== "if" && exit.kind !== "else") {
    return hasTerminatorText;
  }

  // For IF / ELSE the picture is more complex: the step only terminates
  // if EVERY branch (including the implicit FALSE branch when no ELSE
  // exists) reaches a terminator. Otherwise there is a fall-through path
  // to the next step in document order, and the visualiser must draw
  // that edge.
  const groupCards = group.cardIds.map((id) => cardById.get(id)).filter((c): c is FlowCard => Boolean(c));

  if (exit.kind === "if") {
    // IF alone always has an implicit FALSE fall-through, so only a
    // paired ELSE whose branch also terminates closes the step.
    if (!hasTerminatorText) {
      return false;
    }
    const elseCard = findFollowingElse(exit, groupCards);
    if (!elseCard) {
      return false;
    }
    return branchCardTerminates(elseCard, groupCards);
  }

  // kind === 'else': need the preceding IF's branch to terminate too.
  if (!hasTerminatorText) {
    return false;
  }
  const ifCard = findPrecedingIf(exit, groupCards);
  if (!ifCard) {
    return false;
  }
  return branchCardTerminates(ifCard, groupCards);
}

function findFollowingElse(ifCard: FlowCard, groupCards: FlowCard[]): FlowCard | null {
  const idx = groupCards.findIndex((c) => c.id === ifCard.id);
  for (let j = idx + 1; j < groupCards.length; j++) {
    const c = groupCards[j];
    if (c.kind === "else") {
      return c;
    }
    if (c.kind === "branch-item" || c.kind === "error" || c.kind === "timeout") {
      continue;
    }
    return null; // prose / run-script / another if broke the pairing
  }
  return null;
}

function findPrecedingIf(elseCard: FlowCard, groupCards: FlowCard[]): FlowCard | null {
  const idx = groupCards.findIndex((c) => c.id === elseCard.id);
  for (let j = idx - 1; j >= 0; j--) {
    const c = groupCards[j];
    if (c.kind === "if") {
      return c;
    }
    if (c.kind === "branch-item" || c.kind === "error" || c.kind === "timeout") {
      continue;
    }
    return null;
  }
  return null;
}

function branchCardTerminates(card: FlowCard, groupCards: FlowCard[]): boolean {
  // After collapseSimpleIfs / collapseElseWithSingleChild the branch action
  // is inlined into the card's text. Otherwise inspect the branch-items.
  // Strip any inlined handler text so a STOP/RETURN inside an error
  // handler doesn't count as a branch terminator.
  const cardText = stripInlinedHandlers(card.text);
  if (/\*\*(STOP|RETURN)\*\*/.test(cardText) || /\*\*GOTO\*\*/.test(cardText)) {
    return true;
  }
  const children = groupCards.filter((c) => c.kind === "branch-item" && c.parentId === card.id);
  if (children.length === 0) {
    return false;
  }
  return children.every((c) => {
    const t = stripInlinedHandlers(c.text);
    return /\*\*(STOP|RETURN)\*\*/.test(t) || /\*\*GOTO\*\*/.test(t);
  });
}
