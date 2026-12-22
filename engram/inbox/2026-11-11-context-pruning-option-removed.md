# The contextPruning option is removed

2026-11-11, commit b3f5bb0f09. Operator: nobody chose it, so it is off permanently and the option is gone. The cache-ttl pruner trimmed, then cleared, old tool results once a session had been idle past the provider's cache lifetime. An older build wrote `{"mode":"cache-ttl","ttl":"1h"}` into stored configs as a default, so the dev host kept pruning after the default was dropped.

What was not obvious:

- The config schema is strict, so deleting a key from it makes any stored copy fail validation. The way to retire a key is a legacy rule (`legacy.rules.ts`) plus a migration (`legacy.migrations.part-3.ts`). The gateway boot migrates and writes the file back before it validates, and logs the change once. `memoryFlush` was retired the same way.
- The provider plugin hook `isCacheTtlEligible` existed only for the pruner and its per-turn `player-one.cache-ttl` stamp, so it went too. That changed the plugin SDK API baseline (`pnpm plugin-sdk:api:gen`). There are no third-party plugins yet (operator, 2026-11-11), so a plugin SDK change has no users outside this repository's own extensions.
- The "exception for a compaction failure" the operator remembered is not part of the pruner. It is overflow recovery in `run.ts`: when compaction fails or cannot help and one tool result is larger than the window allows, `truncateOversizedToolResultsInSession` cuts that result in the transcript and retries. It is kept, along with the per-request cap on one oversized tool result.
- Old `player-one.cache-ttl` entries stay in transcripts and are ignored.
