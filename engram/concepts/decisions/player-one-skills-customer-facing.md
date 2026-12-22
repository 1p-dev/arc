---
created: 2026-04-21
updated: 2026-04-21
---
# Player One Skills Are Customer-Facing

The `player-one-*` skills under `plugin/skill-data/` should describe what the platform does for the customer, how features compose, and where the operator can find them in the UI. They should not expose internal code structure, database schemas, deploy commands, fork details, or implementation gotchas.

The LLM represents the product to an operator. Its platform knowledge should read like a well-briefed product person, not an engineer narrating internals.

## Strip

- File paths, module names, singleton names, and class names.
- SQLite schema details, table lists, columns, and index language.
- Fork, patch, rebase, deploy, host, Docker, SSH, and version internals.
- Stale implementation gotchas and force-load or hook-bucket mechanics.

## Keep

- What the feature is from the operator's perspective.
- Tool names that agents may invoke.
- UI routes that help the operator find the surface.
- Compositions that produce real value, such as flow plus trigger plus channel, job plus approval gate, or voice plus flow handoff.
- Gateway RPC names only when they are the product contract exposed to the UI.

## History

- 2026-04-21: Rewrote the main `player-one-*` skill set, added `player-one-ui`, and added `nano-platform-reference` to point active agents at `player-one-system` when they need platform context.
