# A new agent's turns sent every tool in full: the third cache keyed on 1p.json's mtime

Found on dev-host on 2026-11-10 by the operator: a test agent (`pip`), forged by main with `agent_forge` and then narrowed with a 29-tool deny list on an approval card, showed every one of its tools in its Prompt tab. The dry run (`prompt-config.assemble`) sent 91 tool schemas eagerly, about 156 kB and 62k estimated tokens, with nothing deferred. Main on the same gateway sent 3 eager tools and deferred the rest. The deny list itself held: none of the 29 were among the 91.

## The chain

- `readAgentToolAllowlistSync` (`runtime/src/agents/tools/policy/allowlist.ts`) cached the composed config keyed on 1p.json's `mtimeMs` alone. The composed roster also comes from `<state>/agents/<id>/agent.json`, and with files-only agent storage (the default, and what dev-host runs) creating an agent writes only that file. 1p.json had last changed at 11:31, the gateway started at 16:18 and `pip` was created at 22:02, so the cache never contained it.
- An agent missing from the composed config reads as an empty allowlist. The gateway logged `[tools-visibility] agent=pip force=0 hinted=0 discoverable=0` and `run tool plan ... inert kernel=0 deferred=0`.
- The turn decider's empty answer means "no filter" (`run/turn-tools-filter.ts`), so the attempt sent every tool the agent's real policy allows, in full. That is the operator's own-turn rule ("a degraded turn"); a turn another party drives fails closed instead.

So every agent created on a running gateway, since the last restart or the last 1p.json write, had this until the next one. Any 1p.json write or a restart hid it.

## The fix

The cache key is now `configSourceCacheKey` (`runtime/src/config/config-source-key.ts`): 1p.json's mtime and size, the agents directory's fingerprint (moves on every create and delete), and the in-process write generation bumped by `clearConfigSnapshotCache()` (covers an in-place edit of an existing agent.json, such as a deny list written on approval).

## The lesson

This is the third cache with the same flaw. #187 (2026-09-04, `40fdb1dbc3`) fixed `isAgentJailed` and `resolveAgentSkillRole` for the same reason and added `configSourceCacheKey` for exactly this, but the allowlist reader kept its own mtime-only cache. Its regression test (`platform-tests/unit/fresh-sandbox-agent-live.test.ts`) read the allowlist only after the create, on a cold cache, so it could not see this one. The new cases in that file warm the cache first, as a running gateway's is. Any cache of a view composed from the config must key on `configSourceCacheKey`, and its test must prime the cache before the change it is meant to see.

## Still open (from the review)

- An empty decider answer still means "no filter" on any turn that is not hosted. It is what turned a missing cache entry into every tool in full. Other inputs still empty it for an ordinary agent: the sync reader's strict `JSON.parse` against a 1p.json the runtime reads as JSON5 (one comment unfilters every agent), an agent.json that fails the schema and is skipped by compose, an in-place agent.json edit or a rename by another process (no key moves), a transient read error, and a custom `tools.forceLoaded` that misses an exclusive `allow`. The construction filter still bounds it to the agent's policy, so it costs tokens, not privilege. The reviewer's proposal: keep "empty means no filter" only for engram and passthrough, give other agents a named sentinel or the role kernel, warn on `force=0`, and move the reader onto `readConfigSourceForProjection`. For the operator to decide.
- `config-source-key.ts` says the agents directory moves on "every delete"; a delete leaves `<id>/` with a `.deleted` tombstone, so only the in-process generation sees it.
