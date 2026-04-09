import type { FlowStep, BodyLine } from './types.js';

// ---------------------------------------------------------------------------
// Flow graph
// ---------------------------------------------------------------------------

/** Strip markdown formatting for structural matching, returning adjusted indent boost. */
function normaliseLine(raw: string): { text: string; indentBoost: number } {
  let s = raw.trim();
  let boost = 0;
  if (s.startsWith('> ')) { s = s.slice(2).trim(); }
  // List items are conceptually nested inside their parent branch
  if (s.startsWith('- ')) { s = s.slice(2).trim(); boost = 2; }
  return { text: s.replace(/\*\*/g, ''), indentBoost: boost };
}

interface EnrichedLine {
  text: string;
  trimmed: string;  // markdown-stripped for structural matching
  indent: number;
  lineNum: number;
}

export interface FlowGraph {
  edges: Map<number, Set<number>>;
  backEdges: { from: number; to: number; line: number }[];
}

export function buildFlowGraph(steps: FlowStep[]): FlowGraph {
  const edges = new Map<number, Set<number>>();
  const backEdges: FlowGraph['backEdges'] = [];
  const maxStep = steps.length > 0 ? steps[steps.length - 1].number : 0;

  for (const step of steps) {
    const targets = new Set<number>();

    for (const g of step.keywords.GOTO) {
      const t = g.target as number;
      targets.add(t);
      if (t < step.number) backEdges.push({ from: step.number, to: t, line: g.line });
    }

    if (step.number < maxStep && !doesStepBlock(step)) {
      targets.add(step.number + 1);
    }

    edges.set(step.number, targets);
  }

  return { edges, backEdges };
}

export function findReachable(edges: Map<number, Set<number>>, start: number): Set<number> {
  const visited = new Set<number>();
  const queue = [start];
  visited.add(start);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const neighbours = edges.get(cur);
    if (!neighbours) continue;
    for (const n of neighbours) {
      if (!visited.has(n)) { visited.add(n); queue.push(n); }
    }
  }
  return visited;
}

// ---------------------------------------------------------------------------
// Step-blocking analysis
// ---------------------------------------------------------------------------

function getMainFlowLines(bodyLines: BodyLine[]): EnrichedLine[] {
  const enriched: EnrichedLine[] = bodyLines.map(l => {
    const n = normaliseLine(l.text);
    const rawIndent = l.text.search(/\S/);
    return {
      text: l.text,
      trimmed: n.text,
      indent: (rawIndent >= 0 ? rawIndent : 0) + n.indentBoost,
      lineNum: l.lineNum,
    };
  });

  const nonBlank = enriched.filter(l => l.trimmed);
  if (nonBlank.length === 0) return [];
  const baseIndent = Math.min(...nonBlank.map(l => l.indent >= 0 ? l.indent : Infinity));

  let errorStart = enriched.length;
  for (let i = enriched.length - 1; i >= 0; i--) {
    if (/^ON\s+ERROR:/i.test(enriched[i].trimmed) && enriched[i].indent <= baseIndent + 1) {
      errorStart = i;
      break;
    }
  }

  return enriched.slice(0, errorStart).filter(l => l.trimmed);
}

export function isTerminalLine(text: string): boolean {
  return /\bSTOP\b/i.test(text) || /\bRETURN\b/i.test(text) || /GOTO\s+step\s+\d+/i.test(text);
}

export function doesStepBlock(step: FlowStep): boolean {
  const main = getMainFlowLines(step.bodyLines);
  if (main.length === 0) return false;

  const baseIndent = Math.min(...main.map(l => l.indent >= 0 ? l.indent : Infinity));

  const last = main[main.length - 1];
  if (isTerminalLine(last.trimmed) && last.indent <= baseIndent + 1) return true;

  return checkBranchCoverage(main, baseIndent);
}

function checkBranchCoverage(lines: EnrichedLine[], baseIndent: number): boolean {
  const branchStarts: { idx: number; type: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.indent > baseIndent + 1) continue;
    if (/^ELSE\s+IF\s/i.test(l.trimmed))                                          branchStarts.push({ idx: i, type: 'ELSE_IF' });
    else if (/^ELSE\b/i.test(l.trimmed) && !/^ELSE\s+IF/i.test(l.trimmed))        branchStarts.push({ idx: i, type: 'ELSE' });
    else if (/^IF\s/i.test(l.trimmed))                                             branchStarts.push({ idx: i, type: 'IF' });
  }

  if (branchStarts.length === 0) return false;

  // Find the last IF-group
  let groupStart = branchStarts.length - 1;
  for (let i = branchStarts.length - 1; i >= 0; i--) {
    if (branchStarts[i].type === 'IF') { groupStart = i; break; }
  }
  const group = branchStarts.slice(groupStart);

  if (!group.some(b => b.type === 'ELSE')) return false;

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
    const endIdx = (b + 1 < group.length) ? group[b + 1].idx : lines.length;
    const branchBody = lines.slice(startIdx, endIdx).filter(l => l.trimmed);
    if (branchBody.length === 0) return false;
    if (!isTerminalLine(branchBody[branchBody.length - 1].trimmed)) return false;
  }

  return true;
}

// ---------------------------------------------------------------------------
// Circular flow reference detection
// ---------------------------------------------------------------------------

export function detectFlowCycles(callGraph: Map<string, string[]>): string[][] {
  const cycles: string[][] = [];
  const WHITE = 0, GREY = 1, BLACK = 2;
  const colour = new Map<string, number>();
  for (const name of callGraph.keys()) colour.set(name, WHITE);

  function dfs(node: string, path: string[]) {
    colour.set(node, GREY);
    path.push(node);
    for (const next of callGraph.get(node) || []) {
      if (!colour.has(next)) continue;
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
    if (colour.get(name) === WHITE) dfs(name, []);
  }
  return cycles;
}
