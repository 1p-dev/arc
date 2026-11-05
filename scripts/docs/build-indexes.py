#!/usr/bin/env python3
"""Build the docs indexes from MANIFEST.md.

Reads every page row in the manifest, groups them by part, and writes the customer index, the
part indexes and the technical index into the docs root. Pages whose file does not exist yet are
marked as not yet written, so the generator can be re-run as pages land.

Usage: python3 scripts/docs/build-indexes.py [docs-root]
"""
import os, re, sys

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MANIFEST = os.path.join(REPO, 'scripts', 'docs', 'MANIFEST.md')
ROOT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(REPO, 'docs')

rows = []          # (section, part_title, id, title, path)
section = None
part = None
for line in open(MANIFEST, encoding='utf-8'):
    if line.startswith('## '):
        section = line[3:].strip()
        part = None
    elif line.startswith('### '):
        part = line[4:].strip()
    # The id cell may be padded for column alignment, so allow any run of spaces.
    elif re.match(r'^\| (C|W|T)\d+\s*\|', line):
        cells = [c.strip() for c in line.strip().strip('|').split('|')]
        rid, title, path = cells[0], cells[1], cells[2].strip('`')
        if cells[-1].startswith('deferred'):
            continue
        if path.startswith('docs/'):
            path = path[len('docs/'):]
        rows.append((section, part, rid, title, path))

def rel(from_dir, to_path):
    return os.path.relpath(to_path, from_dir).replace(os.sep, '/')

def exists(path):
    return os.path.exists(os.path.join(ROOT, path))

def link(from_dir, title, path):
    mark = '' if exists(path) else ' (not yet written)'
    return f'- [{title}]({rel(from_dir, path)}){mark}'

def write(path, lines):
    full = os.path.join(ROOT, path)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, 'w', encoding='utf-8', newline='\n') as f:
        f.write('\n'.join(lines).rstrip('\n') + '\n')

customer = [r for r in rows if r[0] == 'Customer pages']
technical = [r for r in rows if r[0] == 'Technical pages']

# Index pages are manifest rows themselves; the generator owns them.
index_paths = {r[4] for r in rows if r[3] in ('Welcome to Player One', 'What Player One can do', 'Working with Player One',
              'Meet the parts', 'Guides', 'Recipes', 'Technical index', 'Operating Player One')}

# ---- Customer index (docs/README.md) ----
lines = ['# Welcome to Player One', '',
         'Player One is your own AI staff, working for you around the clock. These pages explain what it can do, how to work with it, and what each part is. Start at the top and go as deep as you like.', '']
if any(not exists(r[4]) for r in customer):
    lines += ['This documentation is being written. Pages marked as not yet written are listed so the shape is visible.', '']
parts_seen = []
for sec, part, rid, title, path in customer:
    if part not in parts_seen:
        parts_seen.append(part)
        idx = [r for r in customer if r[1] == part and r[4].endswith('/README.md')]
        head = f'## [{re.sub(r"^Part [IVX0]+. ", "", part)}]({idx[0][4]})' if idx else f'## {part}'
        lines += ['', head, '']
    if path == 'README.md' or path.endswith('/README.md'):
        continue
    lines.append(link('.', title, path))
# glossary and technical pointer
lines += ['', '## For developers and integrators', '',
          '- [Technical documentation](technical/README.md): how Player One is built, the runtime, the flow language, reference and self-hosting.', '']
write('README.md', lines)

# ---- Part indexes ----
blurb = {
    'Part I. What Player One can do': 'One page per kind of thing you might want. Each shows what you say, what Player One does and where you see it.',
    'Part II. Working with Player One': 'How to think about Player One and when to do what: conversations, cost, teaching it, memory, projects, agents and where things live.',
    'Part III. Meet the parts': 'What each part of Player One is, how it fits and where it lives on screen. Each page ends with a link under the hood for the technically curious.',
    'Part IV. Guides': 'One goal each, with numbered steps.',
    'Part V. Recipes': 'Worked examples that combine several parts of Player One into something useful.',
}
GENERATED_INDEX_TITLES = {'What Player One can do', 'Working with Player One', 'Meet the parts', 'Guides', 'Recipes'}
for part in parts_seen:
    prows = [r for r in customer if r[1] == part]
    idx = [r for r in prows if r[4].endswith('/README.md') and r[3] in GENERATED_INDEX_TITLES]
    if not idx:
        continue
    idx_path = idx[0][4]
    d = os.path.dirname(idx_path)
    heading = re.sub(r'^Part [IVX0]+\. ', '', part)
    lines = [f'# {heading}', '', blurb.get(part, ''), '']
    for sec, p, rid, title, path in prows:
        if path == idx_path:
            continue
        lines.append(link(d, title, path))
    lines += ['', f'[Back to the start](../README.md)', '']
    write(idx_path, lines)

# ---- Technical index ----
lines = ['# Technical documentation', '',
         'How Player One is built: the components, the runtime, the flow language, the memory stack, the services, reference material, and how to develop, operate and self-host it. For what Player One does and how to use it, start at the [customer documentation](../README.md).', '',
         'This documentation is being written. Pages marked as not yet written are listed so the shape is visible.', '']
tparts = []
for sec, part, rid, title, path in technical:
    if part not in tparts:
        tparts.append(part)
        lines += ['', f'## {part}', '']
    if path == 'technical/README.md':
        continue
    lines.append(link('technical', title, path))
write('technical/README.md', lines)

print(f'indexes written under {ROOT}: README.md, {len([p for p in parts_seen])} part indexes, technical/README.md; {sum(1 for r in rows if exists(r[4]))}/{len(rows)} pages exist')
