#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseFlow } from '../../src/flowdown/lib/parser.js';
import { checkCapabilities, formatCapabilityReport } from '../../src/flowdown/lib/capabilities.js';

interface CLIOptions {
  paths: string[];
  available: string[];
  json: boolean;
}

function parseArgs(argv: string[]): CLIOptions {
  const args = argv.slice(2);
  const opts: CLIOptions = { paths: [], available: [], json: false };
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--available': case '--capabilities':
        opts.available = (args[++i] || '').split(',').map(s => s.trim()).filter(Boolean);
        break;
      case '--json': opts.json = true; break;
      case '--help': case '-h': printUsage(); process.exit(0);
      default:
        if (!args[i].startsWith('--')) opts.paths.push(args[i]);
    }
  }
  return opts;
}

function printUsage() {
  console.log(`Flowdown Capability Check - verify a flow's required tools and skills are available

Usage: npx tsx runtime/assets/flowdown/check-capabilities.ts <flow-file> [options]

Arguments:
  flow-file                  Path to a .flow.md file

Options:
  --available <list>         Comma-separated list of available capability IDs,
                             e.g. "skill:send-email,tool:crm,channel:operator"
                             Bare names (without kind prefix) also match.
  --capabilities <list>      Alias for --available
  --json                     JSON output

Examples:
  npx tsx runtime/assets/flowdown/check-capabilities.ts flows/client-onboarding.flow.md
  npx tsx runtime/assets/flowdown/check-capabilities.ts flows/client-onboarding.flow.md \\
    --available "skill:send-email,tool:crm,channel:operator"`);
}

async function main() {
  const opts = parseArgs(process.argv);

  if (opts.paths.length === 0) {
    console.error('Error: no flow file specified. Run with --help for usage.');
    process.exit(2);
  }

  let hasMissing = false;

  for (const p of opts.paths) {
    const resolved = path.resolve(p);
    if (!fs.existsSync(resolved)) {
      console.error(`Error: file not found: ${p}`);
      process.exit(2);
    }

    const content = fs.readFileSync(resolved, 'utf-8');
    const flow = parseFlow(content, path.basename(resolved));
    const report = checkCapabilities(flow, opts.available);

    if (report.missing > 0) hasMissing = true;

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatCapabilityReport(report));
      if (opts.paths.length > 1) console.log('');
    }
  }

  process.exit(hasMissing ? 1 : 0);
}

main().catch(err => { console.error(`Fatal: ${(err as Error).message}`); process.exit(2); });
