# Agents and Forge

This page explains how [Agents](https://docs.1p.dev/parts/agents/) works.

An agent is three things held apart on purpose: a registration record, a workspace of files, and a capability card the rest of the platform reasons over. Beside them sits its agent profile, a row in 1p.db that says what kind of agent it is ([Agent profiles](#agent-profiles)). Only the registration confers existence. A directory, a profile card or a stale project link can each describe an unregistered agent, and none of them admits one.

## Registration is the only authority

An agent exists when a valid `<state>/agents/<id>/agent.json` composes into `agents.list`. Each file holds one entry wrapped in `{ schemaVersion, agent }`, and `composeAgentsIntoConfig` merges the files into the runtime view at read time, file winning by id. Per-agent files are the storage model: on a fresh installation `1p.json` carries no `agents.list`. The reason, recorded in `runtime/src/config/agent-files.ts`: one array mutated by many writers loses entries, and one malformed row fails the whole config.

An entry may carry only the keys in `ALLOWED_AGENT_KEYS` (`runtime/src/agents/registry/agent-entry-canon.ts`), among them `workspace`, `agentDir`, `model`, `skills`, `identity`, `subagents`, `sandbox` and `tools`. The boot sweep strips anything else: the schema is strict, so an entry carrying a stray key cannot be written at all.

## The card

Beside the registration sits `<state>/agents/<id>/profile.json`: the routing card, holding `capabilities`, `strengths`, `antiPatterns`, `searchKeywords`, `preloadSkills`, `role` and `domain`. `runtime/src/agents/agent-registry.ts` reads it per call and revalidates by one stat on mtime, size, ctime and inode, so a write from another process is visible immediately. It is deliberately neither a module-scoped map, which hid out-of-process creations until the next restart, nor a file watcher, which once exhausted inotify.

A profile never manufactures an agent. An orphaned card stays inert, and when the authority cannot be read, profile metadata must not become a fallback roster. The two reserved system agents run the other way: `engram` and `passthrough` resolve to fixed built-ins whether registered or not, and a card on disk cannot override them.

## Agent profiles

An agent profile says what an agent of one kind starts with: the tool group it may use, the tools loaded from its first call, the skills force-loaded and hinted, which default `prompt-config.json` it seeds, and which base prompt blocks it has. The profiles are one table, `AGENT_PROFILES` in `runtime/src/agents/agent-profiles/table.ts`: `main`, `coordinator`, `worker`, `coding`, `public`, `engram` and `passthrough`. The nano-skill layers and tool kernels they are built from are in `layers.ts`. The role tables in `prompt-config/config.ts` and the role-to-group mapping in `registry/provision-tool-policy.ts` read these lists and keep no copy, and `table.one-owner.test.ts` holds them to that. A worker's kind (`coder`, `writer`, `designer`, `researcher`, `sysadmin`, `debugger`, `general`, `flowdown-compiler`) is the worker profile with that kind's domain skills (`worker-kinds.ts`). The design is in [private-repo/1p/plans/agent-profiles/PLAN.md](https://github.com/example-org/private-repo/blob/main/1p/plans/agent-profiles/PLAN.md).

The word has two older meanings that this leaves alone: the card above (`profile.json`, the `AgentProfile` type), and a tool policy's `tools.profile`, the base list a tool group starts from ([Tools and tool policy](../runtime/tools.md#groups-profiles-and-lists)).

### The row

Which profile an agent has is its row of `agent_profiles` in `1p.db`, schema version 60, created by `ensureAgentProfilesSchema` in `runtime/src/player-one-db/agent-profiles-schema.ts`. `runtime/src/agents/agent-profiles/store.ts` is the only module that reads or writes it, and `store.one-owner.test.ts` holds the tree to that.

| Column | Holds |
|---|---|
| `agent_id` | the key: the registered id as a turn spells it (`agentProfileRowKey`, through `normalizeAgentId`). Not a foreign key, because registrations are files |
| `profile` | the profile's id. No CHECK, so a row a later image writes survives a rollback: the store reads an id it does not know as no row |
| `worker_kind` | a worker's kind, when it has one |
| `provenance` | `chosen`, a profile somebody gave the agent, or `guessed`, one worked out from its facts |
| `created_at`, `updated_at` | timestamps |

There is no project column. An agent's projects are its `project_links` rows in the same database, and a project's profiles are a join on them. The backup census carries the rows in the `instance` part; a single agent's export does not carry its row.

`resolveAgentProfileId` (`resolve.ts`) answers an agent's profile in this order:

1. `engram` or `passthrough`, by the reserved id;
2. `public`, when the agent is jailed, read live through `isAgentJailed`, which counts the instance's default jail and fails closed while the registrations cannot be read;
3. its row, chosen or guessed, when the row names a profile this image knows. A guessed `public` row is no row, so a guess cannot keep an agent public once its jail is lifted; a chosen `public` row stands;
4. otherwise the inference, `guessAgentProfileId` (`guess.ts`), which follows the tool policy's own facts: the agent's own sandbox block, its stored tool group, the registration's `default` flag and its `tools.profile`.

This runs on every prompt build, so a row that cannot be read is no row: the agent is answered by the inference, and the failure is logged once an interval. Nothing that takes authority from a profile may take that fallback for the answer, because the inference can be wider than the profile somebody chose.

Every agent has its row from the moment it is registered (below). The boot step `fillGuessedAgentProfiles` (`fill.ts`, run after core agents are provisioned) writes a guessed row for a registered agent whose row gives no profile, removes the guessed rows of agents no longer registered, never touches a chosen row and never rewrites a row that gives a profile: a guessed row is written once and not refreshed from the facts. Every boot it runs it logs `[agent-profiles] evt=agent-profile-rows agents=<n> differ=<n>`, and one `evt=agent-profile-row-differs agent=<id> row=<profile> facts=<profile>` line for each agent whose guessed row decides another profile than its facts alone would, such as one whose registration was edited by hand.

### What a profile decides

- **The base prompt blocks**, for every agent (`resolveAgentPromptBlocks`): the cards guidance, the toolsets table, the operator card, the chat-surface skills and the site and project instruction files. Every profile but `coding` allows them all ([Prompt assembly](../runtime/prompt-assembly.md)).
- **Skills and the tools loaded from the first call**, only for a profile marked `exact`, which today is `coding` (`exactAgentProfile` in `row.ts`). Its lists are the whole of what the agent starts with: the shared nano layer is not merged back, a skill list in the agent's own `prompt-config.json` adds to them, and a stored tool list replaces the profile's, as it does for every agent. Every other agent's skills and loaded tools are still looked up by its id, as before profiles. The jail is read first in both readers, so a jailed agent's lists are the jail's whatever its row says.
- **Who may join a team**: a customer-facing agent, which is one jailed or one whose profile is `public`, is refused ([Teams](teams.md)).

Tools are not read from the row. A profile's tool group, and what it leaves out, are stored as the agent's tool override in `plugin-state.json` at creation, which the boot sweep and every `TOOL_CONFIG_VERSION` reconcile rebuild the same policy from.

### Creating with a profile

`agent_create` and `agent_forge` take `profile` and `tools: { deny }`, checked once at the boundary (`parseCreationProfile` in `choice.ts`, `planCreationProfile` in `creation.ts`). A creating agent chooses among the lean profiles only (`CREATABLE_AGENT_PROFILE_IDS`): `worker`, `coding`, and `public` only with `sandbox: true`. `main` and `coordinator` are refused with `profile_operator_creates`, since the agents that talk with the operator are the operator's to create; `engram` and `passthrough` are fixed by their ids; a near spelling is refused with the id to use and never mapped. `tools` takes `deny` and nothing else, denied names must be tools the instance knows and are reduced to the spelling the policy matches, wildcards and `group:` entries are refused, and `tools` without `profile` is refused. On an instance whose default is a jail, a profile or tools are refused (`profile_under_default_jail`), because the new agent is jailed whatever it is called. With neither argument, creation is as it was before profiles.

A choice gives no agent a tool that creation without one would not have given it: a chosen profile registers its group's template less the denied names, and nothing can be added. The one exception is a profile's own `inPlaceOf`, a narrower tool given in place of one of the group's. So nothing compares the new agent with its creator and nobody is asked.

### The coding profile

`coding` is for background coding work: "almost no base prompt", no major tools or skills and "nothing of the web interface" (the owner, 2026-11-10).

- **Tools:** the worker group less the web-interface tools (`WEB_INTERFACE_TOOLS`: `ui_show`, `ui_update`, `panels`, `panel_command`, `chat_folders`, `team_chat_display`, `avatar_browse`, `avatar_set`), stored as a deny, and `teammate_send` in place of `teammate`. Loaded from the first call (`CODING_TOOL_KERNEL`): `context_search`, `tools_load`, `skills_load`, `read`, `edit`, `write` and `exec`.
- **Skills:** seven force-loaded (`NANO_CODING` and `SECURITY`), none hinted.
- **Blocks:** no cards guidance, toolsets table, operator card or chat-surface skill. It keeps the instruction files, ROLE.md, the host rules, the system paths and its workspace and runtime lines.
- **Role:** `runtime/assets/workspace-templates/roles/coding.md`, which tells it to read a repository's `AGENTS.md` and `CLAUDE.md` before changing anything. A coding creation writes it over a ROLE.md a kept workspace already holds.

### The harness profile and harness agents

A harness agent is an ordinary registered agent whose chats run on a coding harness (plan `harness-agents` in private-repo). What it runs on is a row of `agent_harness` in 1p.db (`runtime/src/player-one-db/agent-harness-schema.ts`), read and written only by `runtime/src/agents/agent-harness/store.ts`: the harness (a `HarnessId` of `canon/harnesses/`, no CHECK), the machine (null for this installation), the account (`arc` or `own`), the reach (`folder` or `computer`), the read-only flag, the default model, the models it may use and the names of the `mcp.servers` entries it is given. A harness, account or reach this image does not know reads as no row. The row goes with the agent (`STORED_PLACES` `harness_row`), with the Vault's grants to it as a harness recipient (`vault_harness_grants`), and a new agent of a used id clears the row and the own MCP servers an earlier agent left (`settle.ts`).

- **Profile:** `harness`, exact, with every prompt block, skill and loaded tool off. Its tool group is the worker's less `HARNESS_WITHOUT_TOOLS` (`layers.ts`: the web-interface tools, what the harness does itself, and `sessions_spawn`, `cron`, `gateway`, `site_admin`), which is what its session MCP may serve. It is always a chosen row: only a creation with a harness block, or the seeding, gives it, and the boot's fill records it for an agent with a harness row rather than guess.
- **Seeded:** `claude` (Claude Code) and `codex` (Codex) are registered with the core agents (`agent-harness/seed.ts`), so today's harness chat keys keep resolving under them. Neither can be deleted or made main (`systemAgentRefusal`), and a harness's name is a reserved agent id at creation. An agent of either id already registered as an ordinary agent is left alone (`evt=seeded-harness-id-taken`).
- **Chats:** keyed `agent:<agentId>:acp:<uuid>`, with `acp.agent` the harness. The session authority accepts such a key when the key's agent runs on that harness; `acp.allowedAgents` is checked against the harness (`acpPolicyHarnessOf`). Only a harness agent's own row gives such a session a policy: an ordinary agent that carries a harness's name (a seed skipped because the id was taken) lends none, so its session MCP serves no agent tools (`harnessSessionHasPolicy`). A person writing into a new chat opens it on its harness (`agent-harness/open-chat.ts`, from `chat.send` and the `agent` RPC); a message with provenance opens nothing. A harness agent's key that is no ACP chat is refused at every door (`session-agent-authority.ts`), since its turns never run on the embedded runner. `teammate` start naming it starts it in its home, or a folder inside it (`agent-harness/start-target.ts`), with every gate of a harness start.
- **Home and hand-over:** its workspace is its home, seeded with `AGENTS.md` once, when the agent is made or a seeded one is first seeded (`agent-harness/home.ts`): one line, `DEFAULT_HARNESS_INSTRUCTIONS` ("You're working in Arc, which is in control of the orchestration above you."; Frank, 21 November 2026: it "should be able to be blanked and customised and not overwritten by any of our methods"), and a `ROLE.md` only when its creator gives one. Homes made with the earlier, longer default got the line once, where the file was still that default byte for byte (`migrations/2026-11-21-harness-home-default-instructions.ts`). No turn writes into it: `ensureAgentWorkspace` (`agents/workspace.ts`), which every turn path calls with the agent's id, seeds none of Arc's workspace files for a harness agent, decided from its harness row; an earlier build's first turn left main's onboarding playbook (`BOOTSTRAP.md`) and a `SENTRY.md` there, removed once by `migrations/2026-11-21-harness-home-workspace-files.ts` where they were still as seeded. `buildHarnessHandOver` (`agent-harness/hand-over.ts`) reads its `AGENTS.md` and `ROLE.md`, the site and project instruction files and the machine's notes fresh at every call, with the manager, key and arc lines and the host rules. A file that is missing, empty, or holds only whitespace, comments or its own title leaves no section at all (`hasMeaningfulInstructionContent`, through `readPresentInstructionScopes`), and the home line says the two files are its standing instructions, which it may edit. After the site file it carries `HARNESS-AGENTS.md`, the one practices file for every harness agent, beside `ALL-AGENTS.md` (`resolveHarnessAgentsFilePath` in `instructions/store.ts`; Frank, 21 November 2026), written once with a short set (`agent-harness/practices.ts`, `migrations/2026-11-21-harness-agents-practices.ts`) and never again; no page edits it yet.
- **Changing its settings:** `agent.harness.set` on its page and the `harness_agent_update` tool share one check (`agent-harness/update.ts`). `agent.harness.set` and `agent.createFromTemplate` take `agents.update`'s scope, admin, since they set the block as the operator; a write connection, an Arc app's credential included, is refused. The account, reach, read-only flag (refused where the definition has none), default model, allowed models and MCP servers can change; the harness stays the one it was made on, since it is part of who the agent is and its chats are accepted on its row's harness (the orchestrator, 21 Nov: to use another harness, make a new agent), and the machine (null for this installation, or a `sidekick` record of the machines list) is the operator's alone. A start on a paired computer goes through with `target.machine` (`start-target.ts`) to the client's transport selection, names no folder, and starts in the agent's home on that computer, which the client makes there. An agent editor passes the creation gates and may not widen: no `computer` reach, no letting a read-only agent write again, no MCP server that needs a secret. `agent.harness.get` gives the page the choices. Sessions take a change at their next start.
- **Creation:** `agent_create`, `agent_forge` and `agent.createFromTemplate` take a `harness` block (`agent-harness/creation.ts`) on Claude Code, Codex, Kimi Code, OpenCode or Pi (`CREATABLE_HARNESSES`, `agent-harness/creatable.ts`; OpenCode through Arc's endpoint has [#155](https://github.com/1p-dev/arc/issues/155) open, and Gemini CLI cannot be made one), never with `profile`, `tools`, `skills` or `sandbox`. An agent creator must be in a turn from inside the installation, have `oc_sessions_spawn` among its tools and not be sandboxed; a paired computer to run on and `computer` reach are refused to it, and a registry MCP server that needs a secret (a secret in its `url` or `args` included) waits for the operator, as a change does. The roster reports such an agent as `executionKind: "acp"` with its `harness` block (`rosterHarnessOf`, `agent-harness/execution-kind.ts`), which `agents.list`, `agent.harness.get`, `oc_agents_list` and `harness_agent_update` all give. The block carries `home`, the absolute path of its home on this installation through `harnessAgentHome` (`start-target.ts`), so an agent can make a worktree there before a start; for an agent on a paired computer it is left out, since its sessions start in a folder of its own on that computer, and `machine` names the computer. The page shows it as the Harness list's **Home** row.
- **Tag:** every harness agent is given the agents page's `Harnesses` tag (`agent-harness/tag.ts`, `HARNESS_AGENT_TAG`) once, as it is made: when a seeded one is first seeded (`seed.ts`, not when it comes back with its harness row), when one is created (`registry/create.ts`), and to those made before by the one-time step `migrations/2026-11-21-harness-agent-tag.ts`. Nothing gives it again, so a person's removal holds across restarts.
- **Picture:** a harness agent has a picture of its own on its contact card, made from its harness's logo (`agent-harness/picture.ts`; Frank, 21 November 2026: "it should just be a regular avatar"), as the platform's choice, so the operator or the main agent changes it like any agent's. It is drawn, not cropped (`agent-harness/picture-draw.ts`): the harness's SVG mark rendered into a 640 px box centred on a 1024 px square of the harness's tint (`avatarTint` in its definition), so it is sharp at any stored size and reads as an avatar; the digest the card records is of the mark, the tint and the layout. The marks are the UI's files (`ui/public/harness-logos/claude.svg` and `codex.svg`, from Simple Icons, and `provider-logos/kimi.svg`, named by the canon's `logo`); the runtime carries copies under `assets/avatars/harnesses/`, pinned byte for byte by `agent-harness/picture.test.ts`. A created one gets it in place of the domain face (`registry/create.ts`; a harness with no SVG mark, Gemini CLI, OpenCode or Pi, gives the domain face); the seeded `claude` and `codex` keep theirs on every boot as a core agent keeps its built-in asset (`registry/provision.ts`, by digest, never over the operator's); those made before this build without one got it once from `migrations/2026-11-21-harness-agent-pictures.ts`. The UI guesses no picture for a harness agent; it still draws the harness's mark for a chat keyed by the harness itself (`agent:kimi:acp:...`, from before harness agents), and the provider badge on the picture's corner (`AgentAvatarProviderBadge`).

### Harness permissions

Every check of who may start, message, drive, make or change a harness agent, and give it keys and MCP servers, is in one folder, `runtime/src/agents/harness-permissions/` (Frank, 21 November 2026: centralise it, so the rules are not in pieces everywhere). Its `index.ts` is the only entry, and its header names every door that asks it; `harness-permissions.guard.test.ts` fails an import of a private part from outside, a door the header does not name, a header path that does not exist, and a rule read by hand outside the folder (`acp.allowedAgents` outside the config's own schema and types, or `TOOLS_ACP_HARNESS` outside the tool groups). The parts:

- `policy.ts`: the switches (`acp.enabled`, `acp.dispatch.enabled`), the allowed harnesses (`acp.allowedAgents`), the harness an agent runs on, and who counts as a harness recipient in the Vault (`harnessRecipientOf`).
- `session.ts`: whose chat an ACP session key is, and a harness agent's key that is no ACP chat.
- `start.ts`: who may start one (a `teammate` start, the spawn, a person opening a chat) and who may make or change one. "Coding harnesses among its tools" is `oc_sessions_spawn` in the agent's allowlist (`TOOLS_ACP_HARNESS`), read here alone and kept as that mark, with no migration of stored allowlists.
- `drive.ts`: who may give one work. The operator's own turns, this installation's hooks and API clients pass; anyone outside is refused at delivery, and so is a scheduled job's turn that carries no origin. A teammate's message meets a start's guards.
- `scheduled.ts`: a scheduled job's turn gives one work only when the job's maker could start it (the orchestrator's ruling on review finding L10), asked after `drive.ts` at the same two delivery doors. A scheduled job's turn is one that carries scheduled jobs (`sessions/turn-scheduled-jobs.ts`), never one guessed from the shape of a session key, since a job bound to a chat runs under that chat's own key (the review of lane G, d367ebbc29, N1): a job's run carries its job and every message it sends (a teammate send, a session send, a steer, a harness's first task) carries it on, as the origin travels; a timer's callback carries its timer, with the timer's maker stamp in its entry; and a heartbeat carries the jobs whose events woke it. Every job a turn carries is judged by its maker, read from the cron store, and one heartbeat that names none of its jobs is refused. The maker is the folder's own decision (`scheduledJobMaker`, moved in by the review of lane G, L6), read from what the runtime recorded and never from the `sessionKey` a model may name or null, a timer's target, or `createdBy` (the review's H1 and M2): the operator, when their own connection made the job or saved its words and nobody else has edited it since (`writtenBy`); else the session the runtime stamped as making it or last reshaping it (`makerSessionKey`, `agents/harness-permissions/job-maker.ts`), which must pass the start rule (not sandboxed or jailed, `oc_sessions_spawn` among its agent's tools, not kept from spawning) in a turn from inside; else nobody, and the turn is refused, as it is when the job is gone. A job stored before the stamp counts only when the operator wrote it. A timer's callback carries its job's id and stamp in its data, since its job may be gone; a timer whose stamp is the harness's own session (one it set for itself) passes on the standing of the turn that set it, when that is the operator's, since a harness's tools never start a harness (kept by the orchestrator, 21 Nov 2026). A helper the run starts is given the run's origin but not its jobs, so what the helper sends on meets `drive.ts` only (accepted by the orchestrator, 21 Nov 2026).
- `job-maker.ts`: what keeps the maker stamp honest and where a job may run, the decisions cron's storage follows (moved in by the review of lane G, N1). An edit by anyone but the operator that reshapes a job (`patchReshapesJob`: its payload, target, `sessionKey` or agent) makes the editing session its maker, or clears the stamp when no session is named (`makerStampAfterEdit`); an edit that reshapes nothing keeps it, so a worker may re-enable, reschedule or run another session's job, whose words and maker stay that session's (the review's N4, accepted). Anyone but the operator binds a job only to their own chat (`jobTargetRefusal`): every `session:` target, and a timer's `sessionKey`, must be the session making it, on `cron.add`, `cron.update` and in the `cron` tool before it calls them. `harness-permissions.guard.test.ts` fails a definition of these, or of `scheduledJobMaker`, outside the folder.
- `settings.ts`: what an agent may not widen of what the operator set: the machine, `computer` reach, read-only off, a server that needs a secret. And which change ends an agent's open sessions so they reopen with it (`harnessChangeTightens`, asked by `agent-harness/update.ts`): read-only turned on, computer reach dropped, the machine or the account changed, a model it may use or a server taken away.
- `computer.ts`: whether a session runs on its paired computer, with which reach, and whether a session runs in its reach's own mode (never a read-only one).
- `approvals.ts`: how the harness's own approval prompts are answered.
- `tools.ts`: the tools its session MCP never serves, the read tools a read-only agent is served, and as whom it serves the rest.
- `mcp-servers.ts`: who may give it which MCP server. A registry server that needs a secret is the operator's to give. A server an agent adds for itself waits for the operator's card when it holds a Vault key, or when it is local (a command it runs) and the agent lacks `computer` reach or is read-only, since such a server runs as a plain process outside the harness's sandbox and its read-only setting; at a session start, one stored without that yes is left out with a notice.

The doors that ask it include `session-agent-authority.ts`, `team-chat/start-harness.ts`, `team-chat/target.ts`, `acp-spawn.ts`, `agent-harness/open-chat.ts`, `creation.ts` and `update.ts`, `commands/agent.ts` and `auto-reply/reply/dispatch-acp.ts`, the harness client's `connection.ts`, `computer-session.ts` and `delivery.ts`, the session MCP's `session-agent-tools.ts` and `session-mcp-servers.ts`, and `vault/access.ts`; the header has the full list with what each asks. What stays outside, because the service that owns the data enforces it: the Vault's own grant rules for a harness recipient (`vault/policy.ts`, `vault/service.ts`) and what an MCP server entry may contain (`config/agent-mcp-server-check.ts`). The folder's fixes from the security review of 21 November (findings H1, H2, M4 to M6, M9, L10, L15) each have a hostile test beside it.

### The Tools tab and the row

A group change on the Tools tab, or a permission request that changes the group, records that group's profile as a chosen row (`recordProfileOfChosenToolGroup` in `tool-group-change.ts`); a save that keeps the group records nothing, so a coding agent given one tool back stays a coding agent. A reset (`agent.tools.set` with `clear: true`) records the guessed profile again, except for an agent whose chosen profile narrows its group, `coding` today: its reset stores the override its creation stored and keeps the row, so it returns to the coding profile's tools rather than becoming a plain worker. A row that cannot be read refuses the reset with `clear_failed`, so a coding agent is never widened on a guess.

### A worker's kind

`declaredWorkerKind` (`worker-kinds.ts`) is the one rule: the agent's id when it names a kind, else the kind whose domain skill is `job-worker-<domain>` for the domain its card declares (`code`, `writing`, `creative`, `research`, `sysadmin`), else `general`. No domain makes a debugger: that kind is the Debugger agent, by its id. Nothing reads a kind from the words of a title or description. The forge seeds a forged agent's skills from its domain and profile (`buildForgedSkillsConfig`), and a worker's row records the kind its declared domain gives.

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
| Agent profile | Its row of `agent_profiles` in 1p.db ([Agent profiles](#agent-profiles)). |

The tool groups are `main` (tool profile `full`), `coordinator` (`messaging`), `worker` (`coding`, the tool policy's base list and not the coding agent profile), `support` (an exclusive allow-list), `engram` (clamped) and `passthrough` (`deny: ["*"]`).

## One door for what is stored about an agent

What is stored about an agent sits in several places with no transaction across them, so two functions own every path in and out of it (`runtime/src/agents/agent-record/`).

- **`settleNewAgentRecord`** (`settle.ts`) runs once the registration is durable, and so only for the call that made it, on every path that registers an agent: `agent_create`, the `agents.create` RPC, the CLI's `agents add`, an import, the backup applier, core provisioning and the dev-fake agents (`agent-profiles/store.one-owner.test.ts` holds each to it). It clears what an earlier agent of the same id left in `plugin-state.json` and its contact card, stores a chosen profile's tool override, writes the agent's row (the chosen profile, or the guess), and puts a `prompt-config.json` already in its workspace through the boot's own pass. A built-in agent keeps what is stored under its id, since a registration file that fails its schema is missing for that boot and comes back as the same agent. It never throws; a chosen profile it could not store comes back as a note for the creator.
- **`removeAgentRecord`** (`remove.ts`) is the one removal every delete shares: the `agent.delete` teardown (behind the `agent_delete` tool and a failed creation's rollback), the `agents.delete` RPC, the CLI's `agents delete` with no gateway running, and the removal of an imported agent. It attempts each place in `STORED_PLACES` whatever the others did: the workspace rows, applied updates, tags, contact card and legacy context defaults in the orchestration store; project links, sandbox suggestions, the profile row and team memberships in 1p.db; the five agent-keyed sections of `plugin-state.json` in one write; the agent's entry in `exec-approvals.json`; and the card. It never throws, and a place that failed is reported by name in its `steps`. The registration prune comes before it in the caller, and the workspace is kept or trashed by the caller's choice.

`plugin-state.json` holds five sections about agents: `toolConfig` with `toolConfigVersion`, `ownerAgent`, `agentTitle`, `preloadSkills` and `agentUsage`. `plugin-state-file.ts` is its one reader and writer (`plugin-state-file.one-owner.test.ts`): every write is one read, change and rename, queued in the process, under a file lock other processes honour (`plugin-state.json.write-lock`) and read fresh inside it, and a change that leaves the document as it was writes nothing. A file that is there and does not parse as a JSON object refuses every write with `PluginStateUnreadableError` and is left byte for byte, logged once a process as `evt=plugin_state_unreadable`; an empty file reads as no file.

The CLI's `agents delete` asks this instance's gateway to do the delete (`agent.delete`) when one answers, because the stores are the gateway's while it runs. It deletes by itself only when nothing is listening at the gateway's address, or when the config names a remote gateway, which is not this instance's; when something is listening and does not answer, it deletes nothing and says so (`runtime/src/commands/agents.delete-gateway.ts`).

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
