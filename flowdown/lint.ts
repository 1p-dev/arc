#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseFlow } from '../runtime/src/flowdown/lib/parser.js';
import { runPass1 } from '../runtime/src/flowdown/lib/pass1.js';
import { runPass2 } from '../runtime/src/flowdown/lib/pass2.js';
import { formatText, formatJSON, formatSummary } from '../runtime/src/flowdown/lib/format.js';
import type { ParsedFlow, LintResult } from '../runtime/src/flowdown/lib/types.js';

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

interface CLIOptions {
  paths: string[];
  structuralOnly: boolean;
  json: boolean;
  quiet: boolean;
  fix: boolean;
  flowsDir: string | null;
  gatewayUrl?: string;
}

function parseArgs(argv: string[]): CLIOptions {
  const args = argv.slice(2);
  const opts: CLIOptions = { paths: [], structuralOnly: false, json: false, quiet: false, fix: false, flowsDir: null };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--structural-only': opts.structuralOnly = true; break;
      case '--json':            opts.json = true; break;
      case '--quiet':           opts.quiet = true; break;
      case '--fix':             opts.fix = true; break;
      case '--flows-dir':       opts.flowsDir = args[++i]; break;
      case '--gateway-url':     opts.gatewayUrl = args[++i]; break;
      case '--help': case '-h': printUsage(); process.exit(0);
      default:
        if (!args[i].startsWith('--')) opts.paths.push(args[i]);
    }
  }
  return opts;
}

function printUsage() {
  console.log(`Flowdown Linter - validates .flow.md files against the Flowdown spec

Usage: npx tsx lint.ts <path> [options]

Arguments:
  path                  Path to a .flow.md file or a directory containing them

Options:
  --structural-only     Skip the LLM semantic pass (Pass 2)
  --json                Output results as JSON instead of text
  --quiet               Only show errors and warnings, not passing rules
  --fix                 Show suggested fixes for errors and warnings
  --flows-dir <path>    Directory to resolve RUN FLOW references against
  --gateway-url <url>   Player One gateway URL for Pass 2 (default: $PLAYER_ONE_URL or localhost:3000)`);
}

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------

function findFlowFiles(target: string): string[] {
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  if (!stat) return [];
  if (stat.isFile()) {
    // V2 layout: flows live at `flows/<name>/FLOW.md`. Only FLOW.md files
    // are valid flow entrypoints.
    return path.basename(target) === 'FLOW.md' ? [target] : [];
  }
  if (stat.isDirectory()) {
    // Directory with FLOW.md directly = one flow.
    const directFlow = path.join(target, 'FLOW.md');
    if (fs.existsSync(directFlow)) return [directFlow];
    // Otherwise walk for FLOW.md under subdirectories.
    try {
      const entries = fs.readdirSync(target, { recursive: true }) as string[];
      return entries
        .filter(e => path.basename(e) === 'FLOW.md')
        .map(e => path.join(target, e));
    } catch { return []; }
  }
  return [];
}

// V2 layout: `flows/<name>/FLOW.md`. The canonical `flowsDir` for
// sub-flow reference resolution (R1) is the parent of the flow's
// directory -- NOT the flow's own directory, which would only see
// itself and its scripts/ sibling.
function defaultFlowsDir(file: string): string {
  return path.dirname(path.dirname(file));
}

// ---------------------------------------------------------------------------
// Lint single file
// ---------------------------------------------------------------------------

interface FileResult {
  filename: string;
  flow: ParsedFlow;
  pass1Results: LintResult[];
  pass2Results: LintResult[] | null;
  errors: number;
  warnings: number;
}

async function lintFile(filePath: string, opts: CLIOptions, allFlows: ParsedFlow[] | null): Promise<FileResult> {
  const content = fs.readFileSync(filePath, 'utf-8');
  const filename = path.basename(filePath);
  const flow = parseFlow(content, filename);

  const flowsDir = opts.flowsDir || defaultFlowsDir(filePath);
  const pass1Results = runPass1(flow, { flowsDir, allFlows: allFlows ?? undefined, filePath, rawContent: content });

  let pass2Results: LintResult[] | null = null;
  if (!opts.structuralOnly) {
    pass2Results = await runPass2(content, flow, pass1Results, { gatewayUrl: opts.gatewayUrl });
  }

  const all = pass2Results ? [...pass1Results, ...pass2Results] : pass1Results;
  return {
    filename, flow, pass1Results, pass2Results,
    errors: all.filter(r => r.status === 'error').length,
    warnings: all.filter(r => r.status === 'warning').length,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv);

  if (opts.paths.length === 0) {
    console.error('Error: no path specified. Run with --help for usage.');
    process.exit(2);
  }

  const files: string[] = [];
  for (const p of opts.paths) {
    const found = findFlowFiles(path.resolve(p));
    if (found.length === 0) { console.error(`Error: no Flowdown (.flow.md) files found at "${p}"`); process.exit(2); }
    files.push(...found);
  }

  let allFlows: ParsedFlow[] | null = null;
  if (files.length > 1) {
    allFlows = files.map(f => parseFlow(fs.readFileSync(f, 'utf-8'), path.basename(f)));
  }

  const fileResults: FileResult[] = [];
  let hasErrors = false;

  for (const file of files) {
    const result = await lintFile(file, opts, allFlows);
    fileResults.push(result);
    if (result.errors > 0) hasErrors = true;

    if (!opts.json) {
      console.log(formatText(result.filename, result.flow, result.pass1Results, result.pass2Results, { quiet: opts.quiet, fix: opts.fix }));
      if (files.length > 1) console.log('');
    }
  }

  if (files.length > 1) {
    if (opts.json) {
      console.log(JSON.stringify(fileResults.map(r => formatJSON(r.filename, r.flow, r.pass1Results, r.pass2Results)), null, 2));
    } else {
      console.log(formatSummary(fileResults.map(r => ({ file: r.filename, errors: r.errors, warnings: r.warnings }))));
    }
  } else if (opts.json) {
    const r = fileResults[0];
    console.log(JSON.stringify(formatJSON(r.filename, r.flow, r.pass1Results, r.pass2Results), null, 2));
  }

  process.exit(hasErrors ? 1 : 0);
}

main().catch(err => { console.error(`Fatal: ${(err as Error).message}`); process.exit(2); });
