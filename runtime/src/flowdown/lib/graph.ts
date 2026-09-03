import type { FlowStep, BodyLine } from "./types.js";

// ---------------------------------------------------------------------------
// Flow graph
// ---------------------------------------------------------------------------

/** Strip markdown formatting for structural matching, returning adjusted indent boost. */
function normaliseLine(raw: string): { text: string; indentBoost: number } {
  let s = raw.trim();
  let boost = 0;
  if (s.startsWith("> ")) {
    s = s.slice(2).trim();
  }
  // List items are conceptually nested inside their parent branch
  if (s.startsWith("- ")) {
    s = s.slice(2).trim();
    boost = 2;
  }
  return { text: s.replace(/\*\*/g, ""), indentBoost: boost };
}

interface EnrichedLine {
  text: string;
  trimmed: string; // markdown-stripped for structural matching
  indent: number;
  lineNum: number;
}

export interface FlowGraph {
  edges: Map<string, Set<string>>;
  backEdges: { from: string; to: string; line: number }[];
}

export function buildFlowGraph(steps: FlowStep[]): FlowGraph {
  const edges = new Map<string, Set<string>>();
  const backEdges: FlowGraph["backEdges"] = [];
  const nameToIndex = new Map<string, number>();
  for (const s of steps) {
    nameToIndex.set(s.name, s.index);
  }

  for (const step of steps) {
    const targets = new Set<string>();

    for (const g of step.keywords.GOTO) {
      const targetName = g.target as string;
      if (!targetName) {
        continue;
      }
      targets.add(targetName);
      const targetIdx = nameToIndex.get(targetName);
      if (targetIdx !== undefined && targetIdx <= step.index) {
        backEdges.push({ from: step.name, to: targetName, line: g.line });
      }
    }

    // Sequential fall-through to next step in document order
    const nextIdx = step.index + 1;
    if (nextIdx < steps.length && !doesStepBlock(step)) {
      targets.add(steps[nextIdx].name);
    }

    edges.set(step.name, targets);
  }

  return { edges, backEdges };
}

export function findReachable(edges: Map<string, Set<string>>, start: string): Set<string> {
  const visited = new Set<string>();
  const queue = [start];
  visited.add(start);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const neighbours = edges.get(cur);
    if (!neighbours) {
      continue;
    }
    for (const n of neighbours) {
      if (!visited.has(n)) {
        visited.add(n);
        queue.push(n);
      }
    }
  }
  return visited;
}

// ---------------------------------------------------------------------------
// Step-blocking analysis
// ---------------------------------------------------------------------------

function getMainFlowLines(bodyLines: BodyLine[]): EnrichedLine[] {
  const enriched: EnrichedLine[] = bodyLines.map((l) => {
    const n = normaliseLine(l.text);
    const rawIndent = l.text.search(/\S/);
    return {
      text: l.text,
      trimmed: n.text,
      indent: (rawIndent >= 0 ? rawIndent : 0) + n.indentBoost,
      lineNum: l.lineNum,
    };
  });

  const nonBlank = enriched.filter((l) => l.trimmed);
  if (nonBlank.length === 0) {
    return [];
  }

  // Strip ON ERROR / ON TIMEOUT blockquote handlers from the main-flow
  // line set. Per spec these are single-line directives placed as
  // blockquotes, optionally followed by further blockquoted continuation
  // lines. Anything NOT blockquoted after them returns to main flow --
  // e.g. a root-level `**STOP**` below `> **ON ERROR:** ...` is a real
  // step terminator, not part of the handler.
  const isBlockquote = (l: EnrichedLine) => l.text.trim().startsWith(">");
  const kept: EnrichedLine[] = [];
  let skipping = false;
  for (const l of enriched) {
    if (!l.trimmed) {
      skipping = false;
      continue;
    }
    if (!skipping && /^ON\s+(ERROR|TIMEOUT):/i.test(l.trimmed) && isBlockquote(l)) {
      skipping = true;
      continue; // drop the handler line itself
    }
    if (skipping) {
      if (isBlockquote(l)) {
        continue;
      } // drop blockquote continuation
      skipping = false; // root-level line => back to main flow
    }
    kept.push(l);
  }
  return kept;
}

export function isTerminalLine(text: string): boolean {
  return /\bSTOP\b/i.test(text) || /\bRETURN\b/i.test(text) || /\bGOTO\s+\S/i.test(text);
}

export function doesStepBlock(step: FlowStep): boolean {
  const main = getMainFlowLines(step.bodyLines);
  if (main.length === 0) {
    return false;
  }

  const baseIndent = Math.min(...main.map((l) => (l.indent >= 0 ? l.indent : Infinity)));

  const last = main[main.length - 1];
  if (isTerminalLine(last.trimmed) && last.indent <= baseIndent + 1) {
    return true;
  }

  return checkBranchCoverage(main, baseIndent);
}

function checkBranchCoverage(lines: EnrichedLine[], baseIndent: number): boolean {
  const branchStarts: { idx: number; type: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.indent > baseIndent + 1) {
      continue;
    }
    if (/^ELSE\s+IF\s/i.test(l.trimmed)) {
      branchStarts.push({ idx: i, type: "ELSE_IF" });
    } else if (/^ELSE\b/i.test(l.trimmed) && !/^ELSE\s+IF/i.test(l.trimmed)) {
      branchStarts.push({ idx: i, type: "ELSE" });
    } else if (/^IF\s/i.test(l.trimmed)) {
      branchStarts.push({ idx: i, type: "IF" });
    }
  }

  if (branchStarts.length === 0) {
    return false;
  }

  // Find the last IF-group
  let groupStart = branchStarts.length - 1;
  for (let i = branchStarts.length - 1; i >= 0; i--) {
    if (branchStarts[i].type === "IF") {
      groupStart = i;
      break;
    }
  }
  const group = branchStarts.slice(groupStart);

  if (!group.some((b) => b.type === "ELSE")) {
    return false;
  }

  // Reject if there's top-level content after the branch group
  const lastBranchIdx = group[group.length - 1].idx;
  for (let i = lastBranchIdx + 1; i < lines.length; i++) {
    if (lines[i].indent <= baseIndent + 1 && !/^ON\s+(ERROR|TIMEOUT):/i.test(lines[i].trimmed)) {
      return false;
    }
  }

  // Every branch body must end with a terminal
  for (let b = 0; b < group.length; b++) {
    const startIdx = group[b].idx + 1;
    const endIdx = b + 1 < group.length ? group[b + 1].idx : lines.length;
    const branchBody = lines.slice(startIdx, endIdx).filter((l) => l.trimmed);
    if (branchBody.length === 0) {
      return false;
    }
    if (!isTerminalLine(branchBody[branchBody.length - 1].trimmed)) {
      return false;
    }
  }

  return true;
}

// ---------------------------------------------------------------------------
// Circular flow reference detection
// ---------------------------------------------------------------------------

export function detectFlowCycles(callGraph: Map<string, string[]>): string[][] {
  const cycles: string[][] = [];
  const WHITE = 0,
    GREY = 1,
    BLACK = 2;
  const colour = new Map<string, number>();
  for (const name of callGraph.keys()) {
    colour.set(name, WHITE);
  }

  function dfs(node: string, path: string[]) {
    colour.set(node, GREY);
    path.push(node);
    for (const next of callGraph.get(node) || []) {
      if (!colour.has(next)) {
        continue;
      }
      if (colour.get(next) === GREY) {
        const cycleStart = path.indexOf(next);
        cycles.push(path.slice(cycleStart).concat(next));
      } else if (colour.get(next) === WHITE) {
        dfs(next, path);
      }
    }
    path.pop();
    colour.set(node, BLACK);
  }

  for (const name of callGraph.keys()) {
    if (colour.get(name) === WHITE) {
      dfs(name, []);
    }
  }
  return cycles;
}
