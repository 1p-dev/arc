# Agent profiles, phase 2: an agent can create another that starts lean (2026-11-11)

Plan: an internal plan, "Choosing a profile" and phase 2. Built on phase 1 (`2026-11-11-agent-profiles-phase-1-the-table.md`).

## What it is for, and the ruling

An agent that creates another can make it start lean: a lean profile and fewer tools, so a background agent does not carry what an agent made for talking with a person carries. It is not a way to hand out authority.

Frank's ruling on 2026-11-11, on whether a creator may choose a profile wider than its own with the operator's approval: keep it simple. A creating agent chooses among the lean profiles only, and the agents that talk with the operator are the operator's to create.

## What creation accepts

`agent_create` and `agent_forge` take `profile` and `tools: { deny }`. Checked once at the boundary in `runtime/src/agents/agent-profiles/choice.ts` (`parseCreationProfile`):

- A creating agent chooses among the lean profiles only (`CREATABLE_AGENT_PROFILE_IDS`): `worker`, and `public` only together with `sandbox: true`. `coding` is refused with a sentence saying it arrives in phase 3, which adds it to that list. `main` and `coordinator` are refused with a sentence saying the operator creates those (`profile_operator_creates`). `engram` and `passthrough` are refused: their ids fix them. A near spelling (case, NFKC full-width, surrounding spaces) is refused with the id to use and never mapped, so the id checked is the id stored. `sandbox`, `coder`, `support`, `full`, `messaging` and `minimal` are no profile.
- `public` needs `sandbox: true`, and a sandboxed agent may name only `public`, with no `tools`: the sandboxed path is exactly as before, and no choice is recorded for it.
- On an instance whose default is a jail (`agents.defaults.sandbox` active), a profile or tools are refused (`profile_under_default_jail`, `instanceJailsNewAgents` in `agent-profiles/creation.ts`): the new agent is jailed whatever it is called, and the profile's skills written into its prompt-config.json would replace the jail's own prompt (`sandbox-agent-core`, `sandbox-remember`, `call-reply`). An unreadable config answers that it jails. Found by the check of the simple version, 2026-11-11.
- `tools` takes `deny` and no other key. Nothing can be added: `alsoAllow` is refused as any unknown key is. Denied names must be tools the instance knows (`isKnownToolName`), and are reduced to the spelling the policy matches (`normalizeToolName`: `bash`, `EXEC`, `oc_exec` are `exec`). `*` and `group:` entries are refused. At most 256 names. `tools` without `profile` is refused. A null is an argument left out.
- With neither `profile` nor `tools`, creation is as it was before profiles.

## Why nothing is compared and nobody is asked

Creation without a profile registers `{ profile: "coding", alsoAllow: [five names, ...the worker group's list] }`, and the next boot's sweep resolves the agent as the worker group. A chosen `worker` profile registers `resolveTools("worker", { deny })` (`profiledToolPolicy` in `creation.ts`): the worker group's template less the denied names. That is a subset of the first by construction, and the sweep then resolves both the same way, with the stored deny taken off one. So a lean profile and a deny list give no agent a tool that plain `agent_create` would not have given it, and there is no width rule, no creator read, no approval card and no exemption. `platform-tests/unit/agent-created-with-profile.test.ts` pins it at creation and after a restart.

One detail decides the registration's shape. `resolveAgentTools(...)`, the sweep's resolution, also adds the operator's dynamic tools aimed at the worker group or at the new agent's id. Plain creation gets those only at the next boot's sweep, so registering that resolution would make them the one kind of tool a profile gives earlier than no profile. The registration is therefore the group template less the deny, and the sweep adds the dynamic tools to both kinds of agent alike.

## What it stores

`agent-profiles/creation.ts`:

- **The registration's tools**: the group template less the deny (above). A denied tool is also denied under each spelling the group writes it in (`planProfiledCreation`: `oc_message` for `message`), because the group's lists are filtered by exact name while the policy matches a deny by the normalised one; otherwise the allowlist readers and the Tools tab would still show a tool the agent cannot call.
- **The skills**: the profile's force-loaded and hinted lists written into the agent's prompt-config.json (`seedProfileSkills`), which the workspace bootstrap had just seeded with empty lists. The read-time default is still keyed by the agent's literal id, so this write is what makes the skills the profile's; it is fatal to the creation if it fails. So `profile: "worker"` is not the same as no profile: it seeds the worker's lists (with the worker nano-skills), where a plain agent takes the unkeyed baseline. A forged agent's skills are then written by the forge as for any forged worker.
- **After the registration is durable, and only by the creation that registered the agent** (`settleProfiledCreation`): the stored tool override (plugin-state `toolConfig`, `{ group: "worker", deny }` through `setAgentToolConfig`), which the boot sweep and every TOOL_CONFIG_VERSION reconcile rebuild the same policy from; and the profile as a `chosen` row of `agent_profiles` in 1p.db (`recordChosenAgentProfile`). No worker kind is recorded. An agent created without a profile loses whatever row an earlier agent of its id left and gets its guessed row in the same step (the fill's own guess, so the next boot changes nothing).
- Neither write can fail the creation, since the agent exists by then: the result's `profileNotes` says what could not be stored. Without the stored override the registration still carries the deny until the next boot's sweep, which then gives the group's whole template; without the row the agent resolves by the inference, which is `worker` either way.

The resolver (`resolveAgentProfileId`) gives the new agent its prompt blocks from the chosen row and nothing else yet: skills and tools are read where they were before profiles, which is why creation stores them there. Phase 3 switches those readers.

## Two creations of one id in one message

A model issues many `agent_create` calls in one message, and two of one id both pass the early "already exists" check. Storing the override before registering cannot be made safe by a rollback: both read "nothing was there before", and the one that loses the registration then deletes the winner's override and its deny with it. So the override and the row are written after the registration and only by the winner; the loser writes neither and there is nothing to roll back. The cost is a crash between the registration and the override: the next boot gives the agent the whole worker template. The settle step runs before `ensureProjectEntityLinked`, so a throw there does not leave a predecessor's chosen row on a registered agent.

Left as it was: everything a creation writes before it registers (the workspace files, the card, the preload skills, the seeded skills) is still written by a creation that goes on to lose, and `plugin-state.json` has four unsynchronised read-modify-write writers of the whole file (`tools/registry/agent-tool-config.ts`, `sandbox/ownership.ts`, `registry/title.ts`, `registry/preload-skills.ts`), so parallel creations of different ids can still lose one another's entries.

## A deleted agent's stored tool override goes with it

`forgetDeletedAgentRows` (`registry/delete.ts`) removes the stored tool override in the same `finally` as the profile row, and the CLI's `agents delete` removes both. Before, only `agent.tools.set` with `clear` ever removed an override, so a new agent of a deleted agent's id was rebuilt by the next sweep with its predecessor's tool group and deny list, and guessed from that group. An override was rare while only the operator set one; creation with a profile makes one for every such agent.

## What phase 1 left for this phase

- **Every registration path settles the row.** A write that registers an agent passes `agentFileReviveIds`, so those files are the registration paths: `agent_create` (and through it `agent_forge` and the template and Forge RPCs), the `agents.create` RPC, the CLI's `agents add`, `a2a/pairing/register-imported.ts`, the backup's agent applier, core provisioning and the dev-fake agents. `agent_create` records the chosen row, or clears and writes the guess; every other path calls `forgetAgentProfileRowOfNewAgent` (`store.ts`) for an agent it newly registered. `store.one-owner.test.ts` holds every file that passes `agentFileReviveIds` to one of the two calls. The applier clears only when it registers an id that was not there, and the CLI wizard's "already exists. Update it?" path keeps the row: only a new add clears.
- **The row's key** is the id as a turn spells it (`agentProfileRowKey`: `normalizeAgentId`, with an empty id keying no row), on every read, write and delete, and the fill matches registrations to rows by it.
- **Read failures are each logged.** A failure is logged when its message is new, and again after ten minutes if it lasts (16 messages remembered).
- **A delete reaches the row when the orchestration store cannot open.** `forgetDeletedAgentRows` takes the store, null, or the function that opens it; the `agents.delete` RPC and `remove-imported.ts` pass `getOrchestrationDb` itself.

Nothing in creation reads the creator, so nothing reads its jail: `guess.ts` is as phase 1 left it, and the guess and the boot sweep still read the jail differently on a default-jailed instance (phase 1's note).

## Unfinished, and for phase 3

- A single agent's export carries neither its chosen row nor its stored tool override; an imported agent is guessed.
- The resolver reads a chosen row before the jail. Creation no longer writes a chosen row for an agent a default jail confines (above), but keep the jail ahead of the row when tools and skills follow the profile.
- The CLI's `agents add` and `agents delete` open 1p.db for the row, and `agents delete` writes `plugin-state.json` for the override, beside a running gateway.
- `agent_forge` with a profile has no end-to-end test: it checks the arguments with the same function before any pack is read and passes them to `agent_create`.
- Phase 3 adds `coding` to the lean list, and removes what creation stores itself (the override and the seeded skills) once the readers follow the row.

## Verification

`platform-tests/unit/agent-created-with-profile.test.ts`: real `agent_create`, then a restart (stored `toolConfigVersion` lowered and `loadToolConfigCache`, `ensureCoreAgents`, `fillGuessedAgentProfiles`), then the stored override, the registered policy, the allowlist, the effective skills, the card's role, the profile row and what it resolves to, equal before and after, with a deny. Also: a lean agent holds no tool a plain one lacks, at creation and after a restart, with a dynamic tool given to the worker group; creation without a profile registers exactly the old policy and gets its guessed row at once; a predecessor's chosen row is not inherited; two creations of one id held until both reach the registration leave the winner's stored deny and row; a deleted agent re-created without a profile has no override and no deny, before and after a restart; `main` and `coordinator` are refused and nothing is made. Pure rules: `choice.test.ts` (the hostile inputs), `creation.test.ts`. The delete is in `registry/delete.profile-row.test.ts`, the CLI update in `commands/agents.add.test.ts`. The tool schema snapshot shows `profile` and `tools.deny` on both tools.
