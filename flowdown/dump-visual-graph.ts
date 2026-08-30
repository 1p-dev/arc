#!/usr/bin/env tsx
/**
 * Dump the visualiser graph for a .flow.md file as readable text.
 *
 * Usage:
 *   npx tsx flowdown/dump-visual-graph.ts planning/flowdown/examples/client-onboarding.flow.md
 *   npx tsx flowdown/dump-visual-graph.ts <path> --json
 *
 * Used for sanity-checking the graph decomposition during development.
 * Not a production tool -- the UI builds its own graph via buildVisualGraph.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseFlow } from '../easyclaw/src/flowdown/lib/parser.js';
import { buildVisualGraph } from '../easyclaw/src/flowdown/lib/visualGraph.js';

function main() {
  const args = process.argv.slice(2);
  const jsonMode = args.includes('--json');
  const filePath = args.find((a) => !a.startsWith('--'));
  if (!filePath) {
    console.error('usage: dump-visual-graph.ts <flow.md> [--json]');
    process.exit(2);
  }

  const content = fs.readFileSync(filePath, 'utf-8');
  const flow = parseFlow(content, path.basename(filePath));
  const graph = buildVisualGraph(flow);

  if (jsonMode) {
    // Drop Maps -- not JSON-serialisable
    const { stepByName, cardById, ...plain } = graph;
    console.log(JSON.stringify(plain, null, 2));
    return;
  }

  console.log(`# ${graph.flowName}`);
  console.log(`  ${graph.description}`);
  console.log();
  console.log(`Cards: ${graph.cards.length}   Lines: ${graph.lines.length}   Steps: ${graph.stepGroups.length}`);
  console.log();

  for (const group of graph.stepGroups) {
    console.log(`[step ${group.stepIndex}] ${group.stepName}  (line ${group.line}, ${group.cardIds.length} cards)`);
    for (const cid of group.cardIds) {
      const c = graph.cardById.get(cid)!;
      const firstLine = c.text.split('\n')[0].slice(0, 80);
      const parent = c.parentId ? ` parent=${c.parentId}` : '';
      console.log(`  ${c.id}  [${c.kind}]${parent}  "${firstLine}"`);
    }
    console.log();
  }

  console.log('Lines:');
  for (const l of graph.lines) {
    const label = l.label ? `  "${l.label}"` : '';
    console.log(`  ${l.from} -> ${l.to}   [${l.kind}]${label}`);
  }
}

main();
