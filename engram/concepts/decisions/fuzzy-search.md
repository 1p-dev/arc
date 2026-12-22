---
created: 2026-03-04
updated: 2026-03-06
---

# Fuzzy Search

Client-side header search on Agents, Skills, and Activity pages uses `fuzzyMatch()` from `ui/src/lib/fuzzy-match.ts`.

## Features
- Tokenisation: AND across tokens, OR across fields
- English suffix stemming
- Levenshtein edit-distance for typo tolerance (1 edit for 3-5 char tokens, 2 for 6+)
- Prefix matching

## Server-side
Job search still uses SQL `LIKE %term%` (not fuzzy).
