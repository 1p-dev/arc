#!/usr/bin/env node
// Checker for the Easy docs tree: links, line endings, frontmatter, H1, punctuation, banned
// patterns and provider names. Errors fail the run; warnings are listed.
// Usage: node _check.mjs [file-or-dir ...]   (defaults to the whole tree)
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';

const ROOT = dirname(new URL(import.meta.url).pathname);
const args = process.argv.slice(2);
const targets = args.length ? args.map((a) => resolve(a)) : [ROOT];

const BANNED = [
  'delve', 'foster', 'underscore', 'pivotal', 'showcase', 'landscape', 'robust', 'leverage', 'synergy',
  'holistic', 'granular', 'reach out', 'touch base', 'circle back', 'move the needle', "it's worth noting",
  'importantly', 'at the end of the day', 'in terms of', 'the fact that', 'game changer', 'game-changer',
  'paradigm shift', 'revolutionary', 'groundbreaking', "let's unpack", "here's the thing",
];
const PROVIDERS_CUSTOMER = [
  'anthropic', 'claude', 'openai', 'grok', 'xai', 'kimi', 'moonshot', 'gemini', 'mistral', 'openrouter',
  'deepseek', 'bedrock', 'llama',
];
const PROVIDERS_ALL = ['anthropic', 'claude'];

function walk(p, out = []) {
  const st = statSync(p);
  if (st.isDirectory()) {
    for (const n of readdirSync(p)) if (!n.startsWith('.') && !n.startsWith('_')) walk(join(p, n), out);
  } else if (p.endsWith('.md')) out.push(p);
  return out;
}

let errors = 0, warnings = 0;
const report = (kind, file, line, msg) => {
  if (kind === 'error') errors++; else warnings++;
  console.log(`${kind === 'error' ? 'ERROR' : 'warn '} ${relative(ROOT, file)}:${line} ${msg}`);
};

for (const file of targets.flatMap((t) => walk(t))) {
  const raw = readFileSync(file, 'utf8');
  const isTechnical = relative(ROOT, file).startsWith('technical/');
  const lines = raw.split('\n');
  if (raw.includes('\r')) report('error', file, 1, 'CRLF line ending');
  if (raw.startsWith('---')) report('error', file, 1, 'frontmatter present; the H1 is the title');
  let fenced = false;
  const h1s = lines.map((l, i) => { if (/^\s*```/.test(l)) fenced = !fenced; return [l, i + 1, fenced]; }).filter(([l, , f]) => !f && /^# /.test(l));
  if (h1s.length !== 1) report('error', file, h1s[0]?.[1] ?? 1, `expected one H1, found ${h1s.length}`);
  else if (h1s[0][1] !== 1) report('warn', file, h1s[0][1], 'H1 is not the first line');

  let inFence = false;
  lines.forEach((l, i) => {
    const n = i + 1;
    if (/^\s*```/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (l.includes('—')) report('error', file, n, 'em-dash');
    if (/\s--\s|^--\s|\s--$/.test(l)) report('error', file, n, 'double hyphen');
    const lower = l.toLowerCase().replace(/claude[ _-]code/g, 'coding-harness');
    for (const b of BANNED) {
      const re = new RegExp(`(^|[^a-z])${b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z]|$)`);
      if (re.test(lower)) report('warn', file, n, `banned pattern: "${b}"`);
    }
    const provs = isTechnical ? PROVIDERS_ALL : PROVIDERS_CUSTOMER;
    for (const p of provs) {
      const re = new RegExp(`(^|[^a-z])${p}([^a-z]|$)`);
      if (re.test(lower)) report(isTechnical || PROVIDERS_ALL.includes(p) ? 'error' : 'warn', file, n, `provider name: "${p}"`);
    }
    // relative links
    for (const m of l.matchAll(/\]\(([^)\s]+)\)/g)) {
      const href = m[1];
      if (/^(https?:|mailto:|#)/.test(href)) continue;
      const target = href.split('#')[0];
      if (!target) continue;
      if (/\.(png|jpe?g|gif|svg|webp)$/i.test(target)) { if (!existsSync(resolve(dirname(file), target))) report('warn', file, n, `image not yet added: ${href}`); continue; }
      if (!target.endsWith('.md') && !target.endsWith('/')) report('warn', file, n, `link without .md: ${href}`);
      const abs = resolve(dirname(file), target);
      if (!abs.startsWith(ROOT)) report('error', file, n, `link leaves the docs root: ${href}`);
      else if (!existsSync(abs)) report('warn', file, n, `target not yet written: ${href}`);
    }
    if (/(planning\/|engram\/|\.local\/)/.test(l) && !isTechnical) report('error', file, n, 'reference to planning/, engram/ or .local/');
  });
}
console.log(`\n${errors} error(s), ${warnings} warning(s)`);
process.exit(errors ? 1 : 0);
