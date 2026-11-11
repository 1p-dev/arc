# Agents and Forge

This page explains how [Agents](https://docs.1p.dev/parts/agents/) works.

An agent is three things held apart on purpose: a registration record, a workspace of files, and a capability profile the rest of the platform reasons over. Only the first confers existence. A directory, a profile card or a stale project link can each describe an unregistered agent, and none of them admits one.

## Registration is the only authority

An agent exists when a valid `<state>/agents/<id>/agent.json` composes into `agents.list`. Each file holds one entry wrapped in `{ schemaVersion, agent }`, and `composeAgentsIntoConfig` merges the files into the runtime view at read time, file winning by id. Per-agent files are the storage model: on a fresh installation `1p.json` carries no `agents.list`. The reason, recorded in `runtime/src/config/agent-files.ts`: one array mutated by many writers loses entries, and one malformed row fails the whole config.

An entry may carry only the keys in `ALLOWED_AGENT_KEYS` (`runtime/src/agents/registry/agent-entry-canon.ts`), among them `workspace`, `agentDir`, `model`, `skills`, `identity`, `subagents`, `sandbox` and `tools`. The boot sweep strips anything else: the schema is strict, so an entry carrying a stray key cannot be written at all.

## The profile

Beside the registration sits `<state>/agents/<id>/profile.json`: the routing card, holding `capabilities`, `strengths`, `antiPatterns`, `searchKeywords`, `preloadSkills`, `role` and `domain`. `runtime/src/agents/agent-registry.ts` reads it per call and revalidates by one stat on mtime, size, ctime and inode, so a write from another process is visible immediately. It is deliberately neither a module-scoped map, which hid out-of-process creations until the next restart, nor a file watcher, which once exhausted inotify.

A profile never manufactures an agent. An orphaned card stays inert, and when the authority cannot be read, profile metadata must not become a fallback roster. The two reserved system agents run the other way: `engram` and `passthrough` resolve to fixed built-ins whether registered or not, and a card on disk cannot override them.

## Strengths, and how the coordinator reads them

`buildAgentSelectionBlock` filters profiles to `role === "worker"` inside the job's project and renders one line each, `**<id>** (<name>) [model: <id>]: <strengths>`, followed by four selection rules. Matching is positive only: stored anti-patterns are not injected there. A model reads the prose rather than matching it algorithmically, so strengths in plain operator language are what get an agent chosen.

The `agents_list` tool is the roster surface. Every row carries `dispatchable`, with a `notDispatchableReason` when false. Three things block dispatch, keyed on identity and sandbox status rather than on the editable card: the passthrough relay, the memory agent, and any sandboxed agent.

## The workspace

Workspaces live under `<configHome>/workspaces/<id>` by convention, but an existing agent's is read from its registration, never derived from its id. `bootstrapAgentWorkspace` seeds it once and never force-updates: `AGENTS.md` and `SENTRY.md` come from `runtime/assets/workspace-templates/<role>/` with `{{name}}`, `{{domain}}`, `{{description}}` and `{{emoji}}` interpolated; `ROLE.md` comes from `roles/<name>.md`, falling back to `roles/_default.md`; `prompt-config.json` from a role-shaped default. A workspace-state file carrying `setupCompletedAt` is seeded too, so the agent is born configured and never self-onboards. Main also gets `AUDIO.md` and `default-example-prompts.md`. Passthrough gets no workspace files, and the memory agent only the prompt config and the state marker.

New agents ship with no memory system; a Memory Space is created afterwards through the memory-system flow.

## What a fresh installation has

| Agent id | Role | What it is |
|---|---|---|
| `main` | worker | The front door. Provisioned by the runtime itself, not from `CORE_AGENTS`. |
| `general` | worker | Generalist for routine delegated work. |
| `coordinator` | coordinator | Plans and delegates; never executes. |
| `engram` | engram | Reserved memory maintenance during sleep. Not dispatchable. |
| `flowdown-compiler` | worker | Compiles accepted flows into runnable artefacts. |
| `passthrough` | passthrough | Model relay with no prompt and no tools. Not dispatchable. Its chat greets with "Talk to <model>", naming the live model from the chat's own context, and the composer hides attachments, voice messages, speak-back and calls for it, as it does for a sandboxed agent, because each of those ends in a tool call (`agentSupportsComposerMedia`). |

These come from `BUILTIN_PROFILES`, and `ensureCoreAgents` recreates them on every boot. A `debugger` agent is provisioned on demand. Everything else is forged.

## The forge

Every creation journey, whether the operator picked a pack, described a role in words or had one synthesised, produces one `AgentSpec` and passes it to `createAgentFromSpec`. That single orchestrator runs the irreducible setup, so no entry point can mint a half-built shell.

1. Derive a unique id: an explicit `preferredId` slug first, then the friendly-name slug, then the draft id, suffixed `-2` upward on collision.
2. Resolve the pack's `sandbox` tag. The tag is authoritative for the track: a customer-facing pack can only forge a [sandboxed agent](sandbox.md), and an internal-worker pack can never forge one.
3. Materialise the pack to a local `skills/` directory. Bundled packs are trusted; synthesised packs are scanned fail-closed by `scan_skill.py`, where a critical finding, a missing scanner, a missing `python3` or an empty pack all refuse the forge before any agent exists. Remote packs are declared but not built.
4. Mint the base agent through `agent_create`: write `profile.json`, bootstrap the workspace, copy the avatar, record ownership, then write the registration entry last, under the config write lock.
5. Layer the pack: overwrite `ROLE.md` with a first-person identity anchor above the pack body, write `KNOWLEDGE/` files, persist force-loaded skills into `prompt-config.json`, tag the agent, install the pack's skill bodies into `<workspace>/skills/`, overwrite the avatar, install `welcome-pek.md`, and write `example-prompts.md`. Each step is caught individually, because the agent exists by then.

An agents-updated event fires once every side effect has settled. The entry points are the `agent.forge.commit` RPC behind the Forge UI, the conversational `agent_forge` tool, `agent.createFromTemplate` and live synthesis. `agent_create`, `agent_forge`, `agent_delete`, `agent_profile_update` and `forge_pack_open` sit in `TOOLS_PROVISIONING`, granted through `MAIN_EXTRA_TOOLS`, so the main agent is the one that forges. A new agent lands in the project of the chat that asked for it, and no parameter places it elsewhere.

## Template packs

The gallery is `runtime/assets/templates/packs/`: 77 packs across 13 categories, with a pre-built `_gallery-index.json` so the UI need not read every pack at runtime. Five are tagged `sandbox: true` and sit in the Public-facing category. Operators may add their own under `<configHome>/agent-templates/`, as a single markdown file or a pack directory, scanned live rather than indexed.

A pack holds `template.yaml`, `ROLE.md`, `skills.yaml`, a `skills/<slug>/SKILL.md` per bundled skill, `avatar.webp` with its `avatar.json`, `welcome-pek.md`, `example-prompts.md`, and any knowledge files. Skills live inside the pack so it stays portable and removable as a unit. `template.yaml` carries the id, structural title, friendly name, description, category, domain, emoji, strengths, capabilities, anti-patterns, credit and search keywords, plus `sandbox`, `channel` and `owner` on a customer-facing pack.

Three rules govern them. `skills.yaml` holds slug arrays only, and the loader reads each `SKILL.md` frontmatter for display metadata rather than duplicating names into `template.yaml`, which drifts. A bundled skill's frontmatter `name:` must equal its directory basename exactly, because prompt config, allow-lists, skill status and the UI tier categoriser all key by slug. Descriptions must claim only what a language model can literally execute, so a role that in life involves physical work is written as producing briefs, specs and plans for a person.

## Per-agent settings

| Setting | Where it lives |
|---|---|
| Model override | `agents.list[].model` on the registration entry. Runtime-only, never persisted into `profile.json`. |
| Voice | `voice-config.json` in the agent's workspace. The memory agent's is fixed and refuses writes. |
| Tool policy | Group plus per-agent overrides in `plugin-state.json` under `toolConfig[agentId]`, resolved by `resolveTools` into `agents.list[].tools`. |
| Skill allow-list | `agents.list[].skills`. |
| Preloaded skills | `profile.json`, mirrored into `plugin-state.json`. |
| Prompt assembly | `prompt-config.json` in the workspace. |

The groups are `main` (profile `full`), `coordinator` (`messaging`), `worker` (`coding`), `coder` (deprecated, resolves to `worker`), `support` (an exclusive allow-list), `engram` (clamped) and `passthrough` (`deny: ["*"]`).

## How the coordinator differs

There is one `coordinator` agent, not one per specialism. Its profile role is `coordinator`, so `buildAgentSelectionBlock` never lists it among the workers: it reads that block instead. Its tool group starts from `messaging`, adds orchestration and delegation, grants no provisioning tools, and leaves file and shell tools loadable on demand rather than force-loaded. Its `ROLE.md` opens by telling it that it is a process rather than an assistant.

Jobs bind to it structurally: `job_create` sets `team.coordinator.agentId` to that single id and starts the coordinator in the run's own session key, so runs do not compete for one session. The coordinator protocol is injected server-side by a prompt hook rather than passed in the spawn call.

## Where they are seen

Setup here is agent-first: agents are created by asking the main assistant, not on a form. Manage > Agents (`/agents`) is where they are seen and adjusted, and **New agent** there opens a forge chat with the gallery beside it. An agent's own page is `/agents/<name>`, with `info` (labelled with the agent's name), `workspace`, `skills`, `settings`, `projects` and `advanced` tabs, the menu at the top and a submenu under it for a tab with sections. Settings opens on Permissions (`/agents/<name>/settings/permissions`, the agent's [permission mode](../runtime/tools.md#permission-modes-and-command-approvals) and its allowed and blocked programs), followed by Models, Voice and Memory (`ui/src/pages/agents/agent-settings-tabs.ts`); Advanced holds Tools, Prompt (hidden for an agent with no base prompt) and Dangerous (`agent-advanced-tabs.ts`). Links from before Settings existed (`/advanced/permissions` and the like) are rewritten to their new place (`agentPageLocation` in `agent-page-subtabs.ts`). The reserved Engram agent shows Settings > Models alone.

## Related

- [Agents](https://docs.1p.dev/parts/agents/), the customer page this explains
- [Tools and tool policy](../runtime/tools.md)
- [Skills mechanism](../runtime/skills.md)
- [Prompt assembly and instruction scopes](../runtime/prompt-assembly.md)
- [Configuration](../runtime/configuration.md)
- [Sandboxed agents](sandbox.md)
- [Workspaces and cloud sync](workspaces.md)
- [Jobs and orchestration](jobs.md)
- [Models, providers and routing](models.md)
- [Memory overview](../memory/README.md)
