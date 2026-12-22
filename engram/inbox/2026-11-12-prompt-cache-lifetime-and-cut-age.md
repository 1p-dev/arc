# One resolver gives each route's prompt-cache lifetime, and the compaction cut age follows it

Session compaction strategies plan, tasks 1.1 and 3.3 (an internal plan), built 2026-11-12.

## The resolver

`resolvePromptCacheLifetime({ provider, modelId, api, requestParams })` in `runtime/src/agents/pi-embedded-runner/prompt-cache-lifetime.ts` answers how long the provider keeps a request in its cache after it starts: milliseconds, `"unknown"` or `"none"`. `requestParams` is what `applyExtraParamsToAgent` applied (it now returns its `effectiveExtraParams`): the catalogue row's params merged with the operator's config and agent params.

It reads what a request asks for from the code that builds the request, never a copy:

- Anthropic direct: `appliesAnthropicNativeCacheControl` and `resolveAnthropicNativeCacheControl` (proxy-stream-wrappers.ts, shared with the native wrapper), else pi-ai's marks from `resolveCacheRetention`, else pi-ai's default `"short"`.
- Bedrock: `planBedrockRequest(...).cachePoint`, the same plan the request-shape wrapper places; the operator's `cacheRetention: "none"` turns it off.
- OpenRouter Claude: `OPENROUTER_ANTHROPIC_CACHE_CONTROL`, the mark its wrapper writes.
- OpenAI: `curatedSupportsExplicitPromptCacheMode` and `OPENAI_PROMPT_CACHE_TTL` (openai-ws-connection.ts, the ttl the WebSocket transport sends).

Figures, each checked on the provider's page on 2026-11-12 and quoted in the file: Claude 5 minutes, or 1 hour with `ttl: "1h"` (Anthropic, Vertex, Bedrock); OpenAI GPT-5.6 and later 30 minutes; earlier OpenAI models 5 minutes, 30 with the `24h` retention; Groq 2 hours on `openai/gpt-oss-20b`, `openai/gpt-oss-120b` and `openai/gpt-oss-safeguard-20b`, none on its other models; Moonshot 5 minutes; Ollama's cloud none.

## What the pages and the code said that the plan did not

- **Vertex rows ask for an hour and send five minutes.** The anthropic-vertex rows carry `params.cache_control: { ttl: "1h" }` and are priced for one-hour writes, but nothing applies it: the native cache-control wrapper is installed for provider `anthropic` (and the test harness) only, and `resolveCacheRetention` passes no setting for `anthropic-vertex`, so `createAnthropicVertexStreamFn` hands pi-ai no `cacheRetention` and pi-ai sends its default five-minute mark. The catalogue's Vertex `cacheWrite` (twice input, the one-hour price) therefore overstates what a write costs (1.25 times input). Task 1.4 of the plan owns who places Vertex's marks.
- **OpenAI's `24h` retention is not a day.** developers.openai.com/api/docs/guides/prompt-caching: "Extended retention typically keeps entries available for around 30 minutes and can retain them for up to 24 hours", and organisations without Zero Data Retention default to it. `in_memory` keeps "around 5 to 10 minutes of inactivity, up to one hour". Only named models take `24h` (gpt-5.5, gpt-5.4, gpt-5.2, gpt-5.1 and its codex rows, gpt-5, gpt-4.1); every current curated OpenAI row is GPT-5.6 or later and takes `prompt_cache_options` instead, whose default and only Responses values are `"30m"` and `"12h"`.
- **Kimi Code is not Moonshot's open platform.** Provider `kimi` is the Kimi Code subscription (api.kimi.ai/coding), a separate service; the five-minute page (platform.kimi.ai/docs/guide/context-caching.md) is the open platform's, so only `moonshot` gets five minutes and `kimi` answers unknown.
- Nothing sets pi-ai's `PI_CACHE_RETENTION` environment default, so the resolver does not read it.

## The cut age

`CACHE_CALL_MAX_REQUEST_AGE_MS` (five minutes for every model) is gone from `compaction-cache-cut.ts`. `cacheCallMaxRequestAgeMs(lifetime)`: a known lifetime less a twentieth (`CACHE_CALL_LIFETIME_MARGIN = 0.05`), five minutes when unknown (`CACHE_CALL_UNKNOWN_LIFETIME_AGE_MS`), and no age test when there is no cache. A made cut carries `expectedCache` (`warm` or `none`) and `requestAgeMs`, and the `evt=compaction_cache_call_attempt` line logs them with `cacheLifetime=`; the declined line logs `cacheLifetime=`.

Why a twentieth and not the tenth the idle section uses: idle fires a tenth of the lifetime before its end and at least two minutes before it, so a tenth here would decline every idle call as cold. A twentieth keeps the cut counting on a request until 57 minutes on a one-hour route, three minutes after idle fires at 54. The age is measured from the reply's timestamp, which pi-ai sets before it builds and sends the request (anthropic-messages.js builds the output message with `timestamp: Date.now()` first), so it already errs on the old side. A cut older than the lifetime still declines as `cache_cold`; the cold-cache task (an internal plan) makes the new call compact anyway.

## Gotchas

- `export const X = { type: "ephemeral" } as const satisfies AnthropicCacheControl` has the type `{ readonly type: "ephemeral" }`; passing it to a parameter typed `{ ttl?: ... }` fails tsgo with TS2559 (weak type, no properties in common). Annotate the constant as `Readonly<AnthropicCacheControl>` instead. `check-landing.sh`'s lint step reported it only as `FAIL lint`, since its `--type-check` runs the compiler.
- `realCatalogue.where(...)` throws when no current row matches, which is how the earlier-OpenAI test found every curated OpenAI row now takes `prompt_cache_options`; test an earlier model with an uncurated id.
- `run-on.sh` tests the committed HEAD as it stands when the run takes its lock, so a commit made while a run is queued is what gets tested. Set later work aside as a patch file (`git diff > patch`, restore, `git apply patch`) rather than the shared stash when only the first commit is to be rebased and pushed.

## Curation follow-up

Related nodes: `engram/inbox/2026-11-11-compaction-call-reuses-the-turns-request.md`, an internal note, an internal note (prompt caching).

This was a focused capture during active work, not a complete memory reconciliation.
