---
created: 2026-03-19
updated: 2026-03-19
---
# Gateway Bootstrap Patching: Dist Chunk Duplication

## Problem

Gateway dist patch scripts that assume a single target bundle (for example only `workspace-*.js`) can miss code paths and appear to "not work" in production.

## Root cause

The Player One bundler can inline the same bootstrap loader logic into multiple output chunks. Depending on the import graph, runtime may execute any of the copies. Some chunks contain partial copies (for example an entries array without the allowlist constant), so patchers that require multiple code markers can miss those copies.

## Lessons for patch scripts

- Scan and patch all `.js` files, not a single hardcoded chunk prefix.
- Assume multiple copies of the same logic can exist and must be patched consistently.
- Make patch matching tolerant of partial copies (for example patching an entries array independently of allowlist constants).

