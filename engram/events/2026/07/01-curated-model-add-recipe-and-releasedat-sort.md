# Adding a curated model + the releasedAt sort gotcha (Sonnet 5 worked example, 2026-07-01)

Added Claude Sonnet 5 to the anthropic curated catalogue. The mechanical entry is
in git; what's worth remembering is HOW the picker orders a model family and the
one field a new model must get right, so the next model addition sorts correctly.

## The recipe: adding a curated model

- Single source of truth is `runtime/src/catalog/curated-models.ts`. Add a
  `CuratedModel` object to the provider array (e.g. `ANTHROPIC`), mirroring a
  sibling row: `id`, `name`, `provider`, `api`, `reasoning`, `input`, `cost`
  ({input, output, cacheRead, cacheWrite}), `contextWindow`, `maxTokens`,
  `releasedAt`, `tokenUsage`, `tagline`, `description`, and `capabilities`
  ({coding/reasoning/...: native|limited}). This is the sanctioned place for
  model ids (route-by-capability applies to spawned workers, NOT the catalogue).
- Anthropic cost convention: `cacheRead = 0.1x input`, `cacheWrite = 1.25x input`
  (e.g. Sonnet $3/$15 -> cacheRead 0.3, cacheWrite 3.75). Hold the STANDARD rate
  even during an intro-pricing window; note the intro in the description so the
  estimate doesn't go stale when it ends.
- `tokenUsage`: Opus = "high", Sonnet = "average", Haiku = "low". This drives the
  onboarding budget picker (RoutingDefaultsStep ranks cheapest AGENTIC model) --
  do NOT grade Opus "average" or "Keep costs low" resolves to the flagship.
- `recommended: true` marks the platform default flagship (currently opus-4-8).
  Keep it FIRST in the array. A new non-default model is NOT recommended.

## The gotcha: releasedAt drives the picker's newest-first sort

`compareModelsByRelease` (`ui/src/components/modelProviders.ts:245`) sorts a
curated family newest-first:
- both dated -> `b.releasedAt.localeCompare(a.releasedAt)` (newest first);
- **dated OUTRANKS undated** (an undated row sorts as OLDEST);
- both undated -> `extractModelIdVersion(id)` (higher major.minor first).

So a NEW model with NO `releasedAt` sorts BELOW an older dated sibling. Sonnet 5
(id `claude-sonnet-5`) undated would sort below Sonnet 4.6 (dated 2026-02-17) --
WRONG. It needs a real `releasedAt` newer than its predecessor. Get the actual
date (do not guess): Anthropic's API release notes
(https://platform.claude.com/docs/en/release-notes/api) list launch dates. The
older opus-4-6 row deliberately OMITS releasedAt because undated==oldest is
correct there (it IS the oldest Opus) -- omission is only right when the model
really is the oldest in its family.

Array order (curated-models.ts) != display order (picker). Array-first drives
dispatch + the platform default (opus-4-8 stays first); the picker re-sorts by
date. So a newer Sonnet can display above Opus 4.8 while Opus stays the default.

## Sonnet 5 facts (from claude-api skill + Anthropic docs)

- id `claude-sonnet-5` (no date suffix, pinned snapshot); **released 2026-06-30**.
- 1M context, 128K max output; $3/$15 in/out, **intro $2/$10 through 2026-08-31**.
- Adaptive thinking ON by default; effort low..max (default high); high-res
  vision; **new tokenizer ~30% more tokens** than Sonnet 4.6; near-Opus on
  coding/agentic. No Priority Tier. `budget_tokens` + non-default sampling params
  now 400 (same surface as Opus 4.7/4.8).

## Verify

+ `pnpm vitest run src/catalog/register-curated-providers.test.ts
src/catalog/curated-models.harness.test.ts src/agents/model-catalog.test.ts`.
The provider-count test recomputes from `CURATED.anthropic.filter(m => m.api && m.cost)`,
so it absorbs a new row automatically -- no count to bump.
