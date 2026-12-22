# Cron adopts the one model resolver, and the tier that had to exist first

Lane cron-resolver, branch `lane/cron-resolver`, 2026-09-10. Closes the last path in the model-choice round: every surface now reads `runtime/src/agents/session-model-authority.ts`.

## The trap, which is the durable part

The shared resolver's order is session pin, then the model named at spawn, then the role default, then the chain. Adopting it in cron **as written** inverts the operator's cron ruling: a cron payload's model would drop BELOW the session pin, so whoever last repinned the target chat would silently downgrade a job the operator had configured -- on every fire after the first. A first proposal that simply pointed cron at `resolveSessionModelChoice` was rejected for exactly this.

The fix is a tier ABOVE the session pin, for a model named for the RUN BEING STARTED. The distinction that makes it necessary is spawn-shape, not path identity: a one-shot spawn (`teammate action=start`, `task_spawn_worker`, `sessions_spawn`) creates a fresh session and never fires again, so writing its model once as a pin at creation says the same thing and those paths are unchanged; a cron fires into a long-lived session repeatedly, so "write it at creation and let the pin govern after" honours the payload on the first fire and ignores it ever after.

`resolveSessionModelLadder` is the order; `resolveSessionModelChoice` is its head. It returns a LIST because a caller resolving candidates against a catalogue needs the tiers below the winner: cron drops through a session pin the instance no longer admits to the role default and then to the chain, rather than failing a scheduled run. Only the run tier is strict.

## The two facts cron still owns, deliberately

- **The gmail hook's configured model** (`hooks.gmail.model`) is a tier the shared resolver has never heard of. It sits between the run tier and the session pin, and stays LENIENT (checked with `getModelRefStatus` against `cfg`, skipped when not allowed) where the payload's model is strict, because it is operator config rather than a per-job name. Folding it into the run tier was considered and rejected: it would move its admission check from `cfg` to `cfgWithAgentDefaults` and from `getModelRefStatus` to `resolveAllowedModelRef`, a behaviour change nobody asked for.
- **The floor is an ANSWER, not an absence.** A spawn with nothing named leaves the model unpinned and lets the router resolve it at run time; a cron run has to hand `runWithModelFallback` a primary, so `resolveConfiguredModelRef` stands in for the chain tier and the route travels beside it for the per-attempt thinking levels.

## Strictness: where the line actually is

`resolveAllowedModelRef` refuses only on the ADMISSION set -- `buildAllowedModelSet`, which is the `agents.defaults.models` allowlist plus the catalogue plus the route's fallbacks plus the default. It knows nothing about a provider being down or a model flagged unavailable in `routing_unavailable`. That is why "fail by name on `model not allowed:`" cannot kill a job at three in the morning: an unavailable model is admitted here and falls down the chain at dispatch. Worth knowing before anyone "hardens" this again -- a fix that consults `readUnavailableModelKeys()` or requires `inCatalog` would convert a provider outage into a dead job.

## Left alone, and someone should decide

**Cron does not read a session's pinned EFFORT.** Not in cron's own code and not in the thinking ladder it delegates to (`resolveAttemptThinking` takes no session entry). So for a job with no `payload.thinking` firing into a session someone has pinned to `high`, the run resolves its level from the chain and the defaults, ignoring the pin. The model half of that same session pin IS honoured. The ruling's general form ("the session pin governs only when nothing named a model for it") suggests the effort half should be honoured too, but wiring it in changes what a job naming nothing resolves to, which the cron brief explicitly froze. `resolveSessionModelChoice` already has the tier; cron passes no `effort` on its `sessionPin` and passes `roleDefaultEffort: null`, so it is a two-line change whenever someone rules on it.

## Verification notes worth keeping

- `src/cron/isolated-agent/model-selection.authority.test.ts` runs against the REAL admission logic and the router's own stores (`setRoutingDbPathForTests`, `writeRoutingTable`, `flagModelUnavailable`) rather than a double, because "not permitted" and "not answering just now" are only distinguishable inside it. A non-empty `agents.defaults.models` is what turns admission on at all: with none configured `buildAllowedModelSet` answers `allowAny` and a strictness test passes against any code.
- The unavailable case asserts `readUnavailableModelKeys().has(model)` BEFORE reading anything off the selection, because a flag that never landed makes the case pass against any code -- the known-positive check.
