#!/usr/bin/env python3
"""Set the status column of manifest rows: mark.py T2 T3 [--status 'text']."""
import re, sys
args = sys.argv[1:]
status = 'draft written 2026-09-02'
if '--status' in args:
    i = args.index('--status'); status = args[i + 1]; del args[i:i + 2]
p = 'scripts/docs/MANIFEST.md'
lines = open(p, encoding='utf-8').read().split('\n')
done = []
for n, l in enumerate(lines):
    m = re.match(r'\| ([CTW]\d+) \|', l)
    if m and m.group(1) in args:
        cells = l.split('|'); cells[-2] = f' {status} '; lines[n] = '|'.join(cells); done.append(m.group(1))
open(p, 'w', encoding='utf-8', newline='\n').write('\n'.join(lines))
print('marked', ' '.join(done), '| missing', ' '.join(a for a in args if a not in done))
