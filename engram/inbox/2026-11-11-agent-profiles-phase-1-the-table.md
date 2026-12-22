# Agent profiles, phase 1: the table and the agent_profiles rows (2026-11-11)

Plan: an internal plan, phase 1 "The table" (design agreed with Frank, 2026-11-10). Done when no existing agent's prompt or tools change.

## What owns what

- `runtime/src/agents/agent-profiles/layers.ts`: the nano-skill layers and tool kernels, moved verbatim out of `prompt-config/config.ts`: `NANO_BASELINE`, `NANO_CONFIG`, `NANO_MAIN_EXTRAS`, `NANO_WORKER`, `SECURITY`, `SANDBOX_REQUIRED`, `SANDBOX_FORCE`, `COMMON_HINTS`, `LEAN_TOOL_KERNEL`, `TOOLS_JAILED_KERNEL`. A nano skill for every active agent is appended to `NANO_BASELINE` here now, not in `config.ts`.
- `agent-profiles/table.ts`: `AGENT_PROFILES` for `main`, `coordinator`, `worker`, `public`, `engram`, `passthrough`: tool group, force-loaded and hinted tools, force-loaded and hinted skills, which default prompt-config it seeds (`active`, `sandbox`, `reserved`), and the base prompt blocks (cards, toolsets table, operator card, chat-surface skills, instruction files). `UNKEYED_FORCE_LOADED_SKILLS` is the old `DEFAULT_FORCE`.
- `agent-profiles/worker-kinds.ts`: coder, writer, designer, researcher, sysadmin, debugger, general, flowdown-compiler, each the worker profile plus its domain skills and hints.
- `agent-profiles/store.ts`: every read and write of the `agent_profiles` table in 1p.db.
- `agent-profiles/guess.ts`: the one inference of an agent's profile and worker kind, for an agent nobody chose one for.
- `agent-profiles/resolve.ts`: an agent's profile is fixed for `engram` and `passthrough`, else its `chosen` row, else the inference.
- `agent-profiles/fill.ts`: the boot step that keeps a `guessed` row for every registered agent without a chosen one.

The old role tables in `prompt-config/config.ts` (`ROLE_FORCE_DEFAULTS`, `ROLE_HINT_DEFAULTS`, `ROLE_TOOL_FORCE_DEFAULTS`, `ROLE_TOOL_HINT_DEFAULTS`, `getDefaultConfig`) and `defaultGroupForRole` in `registry/provision-tool-policy.ts` keep their names and keys and read the table. `agent-profiles/table.one-owner.test.ts` fails when a layer is declared again in `config.ts` under any annotation, when a skill the table names is spelled there outside its retirement lists, when a literal list is typed into a role table, or when a group is named by hand in the role-to-group mapping. The passthrough and Engram default configs, which were identical, are one `defaultReservedConfig`.

## Where an agent's profile is kept: a table in 1p.db

Frank ruled on 2026-11-11 that an agent's profile is kept in a table in 1p.db: "yes to the 1p.db table - will it be project aware too - normal basically, and a one-time migration and removal of old code and old files?", "with correct indexes", "because i think we're going to need to add a teams table soon". This replaces the first build, which wrote the profile onto the agent's card (`profile.json`, field `agentProfile`) at boot. That build never shipped, so no instance carries the field and nothing reads it.

The table is `agent_profiles`, schema version 60, created by `player-one-db/agent-profiles-schema.ts` from `migratePlayerOneDb`: `agent_id TEXT PRIMARY KEY`, `profile TEXT NOT NULL`, `worker_kind TEXT`, `provenance TEXT NOT NULL CHECK (provenance IN ('chosen', 'guessed'))`, `created_at`, `updated_at`, and an index on `profile`.

- **No project column.** An agent's projects are its `project_links` rows (`entity_type = 'agent'`, indexed both ways) in the same database, and a second copy could disagree. The profiles of a project's agents are a join on `project_links.entity_id = agent_profiles.agent_id`; the schema comment carries it.
- **No CHECK on `profile` or `worker_kind`.** A later image adds profiles (`coding` is next). An older image that is rolled back to must keep such a row, so the store reads a profile it does not know as no row and never writes a guess over a chosen row.
- **The key is the plain agent id,** so a teams table can refer to an agent by it. It is not a foreign key, because registrations are files, not rows.
- **The agent.json reason still stands.** `agent.json` is validated with the strict `AgentEntrySchema` on every read (`config/agent-files.ts`), so a profile key there would make an older image skip the agent. A table has no such reader.

The backup census owns the table as `instance` (a full backup carries its rows; the target's boot refreshes the guessed ones). A single agent's export does not carry its row yet, which matters once chosen rows exist.

## Chosen and guessed

- A `chosen` row is the profile somebody gave the agent, and it decides. Nothing writes one in phase 1; phase 2's creation calls `recordChosenAgentProfile({ agentId, profile, workerKind? })`.
- A `guessed` row is what the boot's fill worked out. It is a record, not an authority: an agent without a chosen row is still answered by the inference itself, exactly as before, so a wrong or stale guessed row changes nothing. Phase 4 makes the guessed rows the authority when it removes the inference.
- The fill (`fillGuessedAgentProfiles`, in the `core-agents:provision` boot job after provisioning and the project-link reconcile) writes a guessed row for a registered agent that has none, refreshes one whose guess has changed, and removes the guessed row of an agent that is no longer registered, since an older image deletes an agent without knowing the table. It never writes, refreshes or removes a chosen row, registered or not. One read decides what to write, a boot with nothing to change writes nothing, the writes are one transaction on the write slot, one agent's failure does not stop the others, and a failure of the whole step is logged and costs only the record.
- The row is deleted with its agent. `forgetDeletedAgentRows` (`agents/registry/delete.ts`), the removal the teardown, the `agents.delete` RPC and the removal of an imported agent share, removes it in a `finally`: when a step before it throws, and when the orchestration store could not be opened, in which case the function is still called (with `null`) and throws after the row has gone. The row is in 1p.db, so neither failure is a reason to keep it. The CLI's `agents delete` (`commands/agents.commands.delete.ts`) removes no other catalogue row and opens no orchestration store, so it calls the store's `deleteAgentProfileRow` itself after the config write commits, which makes this command open 1p.db. Still not covered: a delete by an older image, and a registration removed by hand. Phase 2 closes those from the other side, by writing or clearing the row wherever an agent is registered.
- **A row that cannot be read is no row.** The profile is read on every prompt build, inside the `before_prompt_build` hook, whose throw is caught above it and leaves the turn with no Player One prompt at all. A first boot whose migration threw before the table's step leaves an open connection with no `agent_profiles` table, and every turn of every agent would then have lost its prompt until a restart. So `resolve.ts` catches the chosen-row read, answers with the inference (what every agent had before profiles were stored), and logs `[agent-profiles] the chosen profiles could not be read from 1p.db ...` at warn once a process. The store itself still throws; the rule is the resolver's. A reader that takes authority from the profile (phase 2's "narrower needs no approval") must not take this fallback for the answer: the inference can be wider than the profile somebody chose.

## One inference

The first build had two inference paths that disagreed (the boot recorder read the composed entry and `resolveDefaultAgentId`; the per-turn path read `agent.json` and the literal id `main`). There is one now, `guess.ts`, used by both resolution and the fill. It follows the tool policy (`resolveAgentTools` and the boot sweep in `registry/provision.ts`): the reserved ids, the jail (`isAgentJailed`), the stored tool group, the registration's `default` flag as the sweep reads it, `tools.profile: "messaging"`, then worker. The registration facts come through the shared entry cache (`policy/agent-entry-cache.ts`), so a turn pays a primary-key read of 1p.db and two map lookups.

The worker kind recorded for a guessed worker is the agent's id when that names a kind, which is what its default skills are looked up by, else the kind its card's words suggest (`resolveSkillsRoleHint`), which is what creation seeded its skills from. An agent `agent_create` made with a plain id is therefore recorded `worker` / `general`, although its default skills are the unkeyed baseline, without `nano-worker-responsibilities`: the id in the row's key says which, and `guessed` says nobody chose it.

## Not switched in phase 1, because each would change output

- Skill defaults are still looked up by the agent's literal id (`ROLE_FORCE_DEFAULTS[agentId] ?? UNKEYED`). Reading them from the profile would add `nano-worker-responsibilities` to `agent_create`d agents whose prompt-config lists no skills.
- The tool group still comes from the stored group or the caller's role (`resolveAgentTools`).
- `resolveRoleHint` (the default prompt-config for an agent with none) still infers; it never answers `sandbox`, which a `public` profile would.

So in phase 1 the profile is read only for the prompt blocks, and every shipped profile allows every block. A chosen row moves no skill and no tool yet. The five block gates are kept although nothing switches one off before phase 3's `coding` profile: `platform-tests/unit/prompt-builder-stability.test.ts` builds the prompt with each block left out in turn, so they are not untested code waiting for a user.

## The lean kernel's names

`LEAN_TOOL_KERNEL` in `layers.ts` is a copy of the list `tools/policy/lean-tool-kernel.ts` owns (3101a5b452 moved the names there so the turn's tools filter can fall back to them without importing the prompt config). A change to the kernel is made there, not in `layers.ts` and not in `config.ts`.

## The jail, as the guess reads it

The guess takes the jail from `isAgentJailed`, which counts the instance's default (`agents.defaults.sandbox`); the boot's tool sweep (`registry/provision.ts`) reads the agent's own sandbox block only. On an instance whose default is a jail, every agent with no block of its own, the default agent included, is recorded `public` while the sweep gives it the `main` or `worker` tool group. The guess is the narrower of the two. `fill.test.ts` pins it, so a later phase that reads authority from the profile meets the disagreement in a test and not on a tenant.

## Verification

Every exported role table, the default prompt configs, the default getters, the effective skills and tools of each default config, the role hints, the forged skill config and the resolved tool policy, for 23 agent ids, dumped as JSON from origin/main (a2cfa6c2ff) and from this tree, are byte-identical. `platform-tests/unit/agent-profile-rows.test.ts` makes an ordinary and a sandboxed agent through the real `agent_create`, runs the fill as the boot calls it, and checks that skills, tools, tool policy, instruction scopes and blocks are equal before and after, with a stored prompt-config in play, that a deliberately wrong guessed row changes nothing, and that a chosen row decides the profile and survives the fill. `runtime/src/gateway/player-one-boot.test.ts` pins that the boot runs the fill once, after provisioning, and that its failure stops nothing. `agent-profiles/store.one-owner.test.ts` walks `runtime/src` and `runtime/extensions` and fails when any file but the store, the schema module and the backup census names the table in code. A dropped table is the fixture for the read that throws: in `resolve.test.ts` (the answer, and the one log line), in `agent-profile-rows.test.ts` (what each agent carries) and in `prompt-builder-stability.test.ts` (the hook's whole result is equal with and without the table).
