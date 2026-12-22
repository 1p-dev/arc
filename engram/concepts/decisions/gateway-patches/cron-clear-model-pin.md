# cron-clear-model-pin

- **Source**: `src/cron/normalize.ts`, `src/cron/service/jobs.ts`, `src/cron/types.ts`, `src/gateway/protocol/schema/cron.ts`, `src/agents/tools/cron-tool.ts`
- **Status**: Active -- source-level patch in an earlier fork

## What

Lets `cron.update` clear an `agentTurn` job's `model` or `thinking` pin by passing an explicit `null` in the payload patch.

## Why

`cron.update` applies the payload patch as a field-by-field merge, and the merge only wrote a field when the incoming value was the expected type. A `null` (or omitted) value meant "leave unchanged", so a stale `payload.model` pin could not be cleared through update at all -- the only way to drop it was to recreate the job and remove the old one. A retired model id left pinned makes the run silently fall back at execution time, so operators hit this whenever a pinned model is renamed or removed.

## What it patches

- `normalize.ts` -- on a patch (not a create), keep `null` for `model`/`thinking` and coerce an empty string to `null`, so the clear sentinel survives normalization. A clear-only patch still resolves to `kind=agentTurn` so it merges instead of rebuilding the payload.
- `service/jobs.ts` -- `mergeCronPayload` deletes the field when the patch carries `null`; `buildPayloadFromPatch` (kind-change path) coerces `null` back to `undefined` since there is nothing to clear there.
- `types.ts` -- the agent-turn payload patch type allows `string | null` for `model`/`thinking`; the full payload type is unchanged.
- `protocol/schema/cron.ts` -- the patch payload schema accepts string-or-null for `model`/`thinking`; create stays string-only.
- `agents/tools/cron-tool.ts` -- tool description notes the `null` clear sentinel.

## Idempotent

Yes. Pure source change in the runtime.
