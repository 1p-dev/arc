---
created: 2026-04-07
updated: 2026-04-07
---

# Hinted skills slice(0,10) cap drops role-specific hints

`getDefaultHintedSkills` in `prompt-config.ts` applied `slice(0, 10)` after concatenating `COMMON_HINTS` + role-specific hints. Since `COMMON_HINTS` was already 10 entries, ALL role-specific hints were silently dropped for every role.

## Root cause

`ROLE_HINT_DEFAULTS` arrays appended role-specific hints AFTER spreading `COMMON_HINTS`. The 10-entry cap then cut exactly at the boundary, keeping only common hints.

## Fix

Prepend role-specific hints before `COMMON_HINTS` so they survive the cap. Reordered `COMMON_HINTS` by importance (context-search first) so the least important common hints are the ones dropped if the combined list exceeds 10. Commit `41f4403`.

## Rule

When combining priority lists with a cap, place higher-priority items first. Do not assume a cap will never be reached -- count the entries.

## History

- 2026-04-07: Found and fixed; all role-specific hints were being dropped silently
