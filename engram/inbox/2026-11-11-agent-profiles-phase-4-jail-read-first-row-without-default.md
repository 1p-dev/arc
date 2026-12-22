# Agent profiles, phase 4 piece 8: the jail is read first, and a row never records the instance's default jail (2026-11-11)

Piece 8 of the phase 4 build plan (`.local/profiles-build/phase-4-plan.md` in the 1p checkout, untracked; the plan itself is an internal plan), "The jail is read first, and never recorded from the instance default". Built in commit 439d4771da. Pieces 1 to 7 and their follow-ups were already on main.

## What it does now

- `resolveAgentProfileId` (`runtime/src/agents/agent-profiles/resolve.ts`) is `reserved ?? (isAgentJailed ? "public") ?? chosen row ?? inference`. The jail is read live, the instance's default (`agents.defaults.sandbox`) included, before any row. Before, a chosen row came first, so a coding agent the operator jailed kept the coding profile's prompt blocks while its skills and tools were already the jail's (`getEffectiveSkillsConfig` and `getEffectiveToolsConfig` gate the exact profile on the jail).
- The inference the rows are written from (`guessAgentProfileId` in `guess.ts`) reads the agent's own sandbox block, as the boot's tool sweep does (`registry/provision.ts`), not `isAgentJailed`. On an instance whose default is a jail, an agent with no block of its own is recorded `main`, `coordinator` or `worker` (what the sweep makes it), where it was recorded `public`. It still resolves to `public` while the default stands. The boot's fill refreshes a `public` row an earlier build guessed that way at the next boot; the debugger strip does not run on that refresh (the old row's worker kind is null, not `debugger`).
- `recordProfileOfChosenToolGroup` (`tool-group-change.ts`, from piece 7) skips only an agent its own block jails. An agent jailed by the instance default alone has the Tools tab's group recorded, so its row is not behind the Tools tab once the default is turned off.
- The reading without the default is `isAgentJailedByItsOwnBlock` in `runtime/src/agents/policy/local-resource-principal.ts`, beside `isAgentJailed`, off the same projection: each row now carries `ownPrincipal` (the canon's `resolveAgentLocalResourcePrincipalFromEntry` on the entry alone) beside `principal` (with the default filled in). It keeps the execution-kind order (a remote agent is never jailed) and fails closed like `isAgentJailed` when the registry cannot be read. `readAgentJailStatus` and the new reading share one private `jailStatusBy`.

## What was not built, and why

The plan's third bullet, "a `public` row on an agent that is not jailed is read as no row", was not built:

- On main, `resolve.ts` reads only chosen rows, and the only writer of a chosen `public` row for an unjailed agent is the Tools tab's `support` group, where the inference answers `public` anyway. So the rule would change nothing in production today.
- It would break the teams rule landed the same day (af66fdc00a, `runtime/src/teams/eligibility.ts`): an agent whose profile resolves to `public` cannot join a team, sandboxed or not, and its tests (`teams/eligibility.test.ts`, `teams/rpc.test.ts`) plant a chosen `public` row on an unjailed agent. `table.ts` also defines `public` as "customer-facing agents, sandboxed or not".
- Its stated reason, a row an older image wrote under a default jail, no longer holds: rollbacks to an older image are not supported (decision of 2026-11-11, "No change is shaped around a rollback to an older image").

What remains true belongs to piece 10, when guessed rows start to decide: a guessed `public` row on an unjailed agent should read as no row, so that a guess this build or an earlier one wrote under a default jail cannot outlive the default once the fill stops refreshing. Scope it to guessed rows, or the teams rule changes. Piece 9's shadow cannot see such rows while the default stands, because the jail answers `public` for both sides.

## Who changes

- Rows: on an instance whose default is a jail, agents with no block of their own. Nothing reads a guessed row yet.
- Prompt: only an agent with a chosen `coding` row that is jailed now. Creation refuses a profile under a default jail and with `sandbox: true` (`creation.ts`, `choice.ts`), so such an agent exists only where the operator jailed a coding agent after creating it. It gains the blocks the coding profile leaves out (the sandbox's cards lines, the operator's name, the channel skills). Every other profile has every block.
- Not checked on a host (the brief allowed no host access): whether dev-host's `agents.defaults.sandbox` is a jail and whether any coding agent is jailed. Expected: neither.

## Tests

- `resolve.test.ts`: the jail ahead of a chosen row (own block, default, opt-out block); a jailed coding agent's blocks are `public`'s; the inference without the default.
- `fill.test.ts`: the default-jail case flipped (rows `main` and `worker`, resolved `public`; default off, the next fill changes nothing); a `public` row guessed under the default is refreshed.
- `tool-group-change.test.ts`: a group change for an agent the default alone jails is recorded, resolves `public`, and a clear records `worker`.
- `policy/jail-status-config-read.test.ts`: `isAgentJailedByItsOwnBlock` against `isAgentJailed` for no block, an opt-out block and an own jail under a default jail; fails closed on an unparseable config.
- `platform-tests/unit/agent-profile-rows.test.ts`: through `agent_create` on a default-jailed instance, the row is `worker` at once, the agent resolves and carries `public`, the fill adds `main` as `main`, and with the default off nothing changes.

## Verification

On the build-host runner (`.local/arc-build/runners/run-on.sh build-host`), never on the dev box.

- 439d4771da: `build_dist` passed; 24 runtime test files, 291 tests (every `agent-profiles`, `agent-record` and `policy` test, the principal, sandbox-classifier, agent-profiles store and table, plugin-state and teams store one-owner guards, teams eligibility and RPC, the `agents.create` RPC's workspace row, `plugin-graph-budget`) passed; platform-tests `agent-profile-rows`, `agent-created-with-profile`, `agent-tools-profile-row`, `backup-agent-roundtrip` and `prompt-builder-stability`, 78 tests, passed; `oxlint --type-aware --type-check` and `oxfmt --check` on the eight changed runtime files clean. Log `build-host-439d4771da-20261111T194649Z.log`.
- A temporary commit (0f3640050f, dropped) turned each rule off: the chosen row ahead of the jail, the guess and the Tools tab writer counting the default again, and the new accessor reading the principal with the default. All eight new tests failed at the assertion that pins their rule; the 34 others in those files passed. Log `build-host-0f3640050f-20261111T194929Z.log`.

Not run: check-landing (the brief said not to). Not done: the sweep itself under a default jail (the plan's own task, older than profiles).

## Curation follow-up

- Related: an internal note (piece 7), an internal note, the teams public-profile rule (af66fdc00a).
- No quick corrections were made elsewhere.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
