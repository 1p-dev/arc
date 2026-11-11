# Tools and tool policy

This page explains the tool machinery behind [Agents](https://docs.1p.dev/parts/agents/): how a tool is defined, how the runtime decides which tools one agent can see and call in one session, and what `exec` may run once it is called.

## What a tool is

A tool is a plain object with a `name`, an optional `label`, a `description`, a JSON Schema `parameters` object and an `execute` function. Most tools are exported as a factory that takes the run context (`ctx.agentId`, `ctx.sessionKey`, `ctx.workspaceDir`, `ctx.config`) and returns that object, so one module can serve every agent. The factories live under `runtime/src/agents/tools/`, grouped into subdirectories for jobs, sessions, Flowdown, operator escalation, dynamic tools and policy.

Registration happens in one place. `installCoreAgentTools()` in `runtime/src/agents/tools/core-tools-install.ts` calls `api.registerTool(factory)` for every core tool; an extension registers through the same `registerTool` on the plugin API. Each call does two things: it adds the factory to the set the runtime constructs for a run, and it records the tool's name, label, description and parameters in the catalogue. A tool that sets `ownerOnly: true` also teaches the owner-only name set at that moment, so the answer to "is this name owner-only" is right before any run has constructed it.

Native tools are the exception. `read`, `write`, `edit`, `exec`, `process`, `web_search`, `web_fetch`, `image_generate` and the other built-ins are constructed by the runtime rather than registered, and the model sees their schemas on the API tools field every turn. So that they are still findable, `runtime/src/agents/tools/registry/catalog.ts` seeds the catalogue with a hardcoded mirror of them carrying short descriptions. The mirror is a contract of its own: agents read those strings, and a unit test pins them.

Operators can also author tools at runtime. Dynamic tools (`runtime/src/agents/tools/dynamic/`) are HTTP-backed definitions stored on disk, created with `tool_create` and registered like any other tool, with their current definition re-read from disk at call time.

## The catalogue

The catalogue is the registry of everything discoverable: one `Map` per process, held on a global singleton because the plugin loader evaluates seam modules a second time in a graph of its own. It exposes `listTools`, `getTool` and a keyword `searchTools` that scores each entry against the query terms, weighting an exact name match highest.

Agents read it through `tools_search` and the tool bucket of `context_search`. The web UI reads it through the `agent.tools.catalogue` RPC, which returns core tools grouped by section alongside the plugin tools available to that agent. The full list of tools and toolsets belongs on the [tools reference](../reference/tools.md), not here.

## Groups, profiles and lists

A stored policy is four fields on `agents.list[i].tools` in `1p.json`, and the vocabulary is narrower than it sounds.

| Field | Meaning |
|---|---|
| `profile` | One of `minimal`, `coding`, `messaging`, `full`. Grants core tools only, so a profile alone yields no registered tools at all. |
| `allow` | Exclusive. It replaces the surface: only these names, plus `alsoAllow` and the floor, survive. |
| `alsoAllow` | Additive on top of a profile. This is what the skills call the allow list. |
| `deny` | Removes names, except the floor. `deny: ["*"]` is the one route to a toolless agent. |

Operators do not normally write those four. They pick a group: `main`, `coordinator`, `worker`, `engram`, `support` or `passthrough`. `coder` was a second name for `worker` and is no longer a group: an override stored under it is read as `worker`. Group templates live in `runtime/src/agents/tools/policy/agent-groups.ts` and resolve into the four fields above. The group and any per-agent `alsoAllow` and `deny` overrides are stored in `plugin-state.json` under `toolConfig[agentId]`; the resolved four fields are written to the runtime config by the provisioning sweep. `resolveAgentTools` in `runtime/src/agents/registry/provision-tool-policy.ts` is the single resolution path, used by both the boot sweep and the `agent.tools.set` RPC, so the sandbox pin and dynamic-tool union can never be dropped by a parallel implementation. An unrecognised role resolves to `worker` with one warning per agent per process.

The sweep rewrites what it recognises, which means a hand-authored policy needs a recognisable shape to survive: `profile: "minimal"`, or a bare `allow` with no profile.

Toolsets are a separate idea. They are named bundles of related tools (`job-admin`, `workspace-use`, `web`, `flow-runs` and others) defined in `runtime/src/agents/tools/registry/toolsets.ts`, addressable by id so a skill can tell an agent to pull a whole group in one call. A toolset grants nothing: its expansion is clamped to the agent's allowlist, and names outside it are reported back as unavailable.

## The layering order

Eight layers stand between the catalogue and a tool actually running, broadest first.

1. **The catalogue.** Every registered tool plus the built-in mirror, and the tools an operator package's code registers. A tenant plugin's tools are not recorded. Nothing outside it can be named.
2. **The stored policy.** The group template plus operator overrides, resolved by the provisioning sweep into `profile`, `allow`, `alsoAllow` and `deny` on the agent's config entry.
3. **Hard exclusions** (`policy/tool-hard-exclusions.ts`). Names no policy can grant: `oc_vault_manage` for every agent, `oc_vault` for sandboxed and passthrough agents. Checked before the allowlist so a refusal reads as excluded by design rather than "ask the operator".
4. **The allowlist reader** (`policy/allowlist.ts`). The owner of "can this agent call this tool": `allow` and `alsoAllow` unioned with the required floor and the operator-tool grant, minus `deny`. The floor for an ordinary agent is `tools_load`, `operator_notify` and `teammate` (the last dropped when an exclusive `allow` omits it); sandboxed, passthrough and engram agents get no floor. The operator-tool grant (`policy/operator-tool-grant.ts`) adds the tools operator packages registered for an agent whose policy is the main, coordinator or worker group's, narrowed by each package's `toolRoles`; unlike the floor, `deny` removes them. A readable config with no policy for the agent returns null, meaning no ceiling; an unreadable one fails closed.
5. **Visibility tiers** (`policy/visibility.ts`). Which of the allowed names get a schema this turn. Its inputs are gathered per turn by the prompt builder's tools phase and the decision is made by `resolveTurnAllowList`.
6. **The construction filter** (`pi-tools.policy.ts`, `pi-tools.ts`). Global, per-agent, per-provider, channel-group, sandbox and subagent policies applied when the tool objects are built. Subagents lose a fixed set outright, and a leaf subagent at maximum spawn depth also loses the spawn and discovery tools. The operator-tool grant joins the profile step here, for tools built from the claiming package's own registration only. This layer protects the floor names from itself, but it cannot attach anything layer five dropped.
7. **Channel and model-provider clamps.** Per-channel removals and a per-provider removal set, applied after everything above.
8. **Dispatch gates.** Owner-only names are stripped for a run whose sender lacks owner authority, and for a jailed agent `isToolReachableBySandboxAgent` is a second, fail-closed check at the invoke endpoint.

A fix that does not reach layer four has not changed what the agent can call.

## Core and deferred tools

Being allowed is not the same as being attached. Within the allowed set, the visibility resolver sorts names into three tiers: force-loaded tools ship their full schema on every turn, hinted tools appear as one row in the prompt's `## Available Tools` table, and discoverable tools appear nowhere and are found through `tools_search`. A fourth category, session-loaded, is appended to the force-loaded list.

Every non-jailed agent keeps a small discovery kernel force-loaded (`teammate`, `context_search`, `skills_load`, `tools_search`, `tools_load`, `oc_vault`, `save_memory`, `todo`) plus a handful of role tools; the rest of the catalogue is deferred. Order matters, because the emitted list is a prompt-prefix cache contract: role defaults first in their stable order, then session-loaded names sorted alphabetically.

`tools_load` is how a deferred tool arrives mid-conversation. It takes exact names, toolset ids, or both, checks the hard exclusions, then the allowlist, then the owner-only set, and writes what survives to `loadedTools` on the session entry. The load persists for the rest of the session and the new definitions attach to the running turn, so the model can call them immediately without a follow-up turn. One call loads as many names and toolsets as the work needs. An optional `call` is a shortcut for exactly one tool: `tools_load({ tools: ["<name>"], call: { ... } })` loads it and runs it with those arguments in the same step. Beside several names or a toolset, `call` does not run; everything named still loads, and the result says so. Refusals are explicit and terminal: `excluded_by_design`, `unavailable_for_agent` and `owner_only` each tell the agent not to retry, which is what stops a tool-not-found loop. `tools_manage` makes a change permanent instead, writing force or hint entries to the agent's `prompt-config.json`, and cannot widen what the outer gate allows.

## Sandboxed agents

A sandboxed agent is pinned to the `support` group regardless of its role, and stored overrides cannot widen it. Its surface is the jail floor `SANDBOX_BUILTINS`: workspace-jailed reads and search, its own todos, `suggestion_record` and the sandbox knowledge proxies. It has no `operator_notify` and no `timer` (operator ruling, 2026-10-20). It has no `tools_load`, its hint rows are suppressed, and its advertised list is the persisted jail allowlist rather than a role kernel, so nothing can be attached later and a narrowed jail never advertises what the invoke gate would refuse. Custom tools granted to a jailed agent must carry the `sandbox_` prefix. See [Sandboxed agents](../subsystems/sandbox.md).

## Where it is changed

An operator edits one agent's policy from Manage > Agents (`/agents`), on the agent's Advanced tab (`/agents/<name>/advanced`) and its Tools sub-tab: pick a group, then add or remove individual tools. The same data is reachable over RPC as `agent.tools.get`, `agent.tools.set` and `agent.tools.catalogue`, all at the `operator.write` scope. Removing one name from every agent at once is the pair below. Changes take effect without a restart, because the writer refreshes the running config snapshot under a lock.

## Clearing a tool name a rename left behind

A tool rename leaves the old name in whatever policy lists held it. It grants nothing, no tool answers to it, and it costs one "allowlist contains unknown entries" warning per agent construction, for ever. Until #658 the only removal was the Tools sub-tab, one agent at a time, which is how a single rename came to leave fourteen agents carrying `host_site` after the tool became `hosting`.

That warning is only for the stale case. An allowlist entry that matched nothing in the tool set a run built gets one message per reason, and only this one names the removal pair:

| The entry is | The message says | Remove it? |
|---|---|---|
| registered, owner-only, and this run's sender is not the owner | "allowlist names owner-only tools not built for this run" | No, it is back in an owner session |
| registered, and absent from this construction for another reason | "allowlist names registered tools this runtime did not build" | No, enable the plugin, or take the name out of the group template |
| registered by nothing in this runtime | "allowlist contains unknown entries" | Yes, the pair below |

The classification reads the same tool catalogue `agent.tools.staleName.preview` reads, so the warning and the preview cannot disagree about whether a name is dead. They did until 2026-09-04: three registered owner-only tools were reported as unknown on a live tenant and the suffix sent the operator to a removal that skips a template-granted name by design.

The Tools sub-tab now carries **Remove a stale tool name**, and the same pair is reachable over RPC at the `operator.write` scope:

| Method | What it does |
|---|---|
| `agent.tools.staleName.preview {name}` | Lists every agent and every list carrying the name, in both stores, and says whether the name is registered, the former spelling of a tool that still exists, or unknown to this runtime. |
| `agent.tools.staleName.remove {name, agentIds?}` | Removes it from the operator override in `plugin-state.json` and from the resolved policy in the runtime config, one audit line per agent. An agent that cannot be written is reported and the rest still run. |

Three rules make the bulk edit safe to run against a whole instance. The name is matched exactly (trimmed and lower-cased), so clearing `gateway` never takes `oc_gateway`. Nothing but that name moves: no list is re-sorted and no agent is re-resolved, because an operator clearing one dead name across fourteen agents must not be handed fourteen silent policy changes with it. And an agent whose group template or dynamic tools would emit the name again is reported and skipped rather than written and reverted by the next sweep, if a template still names a retired tool, the fix is to take it out of the template.

Neither method is an agent tool. Tool policy is operator-managed, and this does not change that.

## Permission modes and command approvals

Tool policy decides whether an agent can call `exec`; its permission mode decides what that call may run on this computer without asking the operator. Modes shipped in 0.3.257. `runtime/src/canon/exec-permission-modes.ts` owns the facts every surface reads: the presets and what each means for the gate, the everyday programs, the approval window and how a program is named on the card. The UI's copy in `ui/src/lib/permissionModes.ts` is pinned to it by `exec-permission-modes.ui-parity.test.ts`.

| Mode | What runs without asking |
|---|---|
| Conservative (`conservative`) | Only programs the agent has been allowed. Inline code (`python3 -c`), heredocs, a redirect that writes a file and disguised commands ask even for an allowed program. |
| Most things (`most-things`) | The everyday programs in `EVERYDAY_PROGRAMS` (file and text tools, archives, `curl`, `git`, `python3`, `node`, the package managers, media and document tools, Player One's own `player-one-docs` and the rest of the PDF pipeline the `pdf` skills use, `[` and `test`, and `sleep`) and anything allowed; anything new asks once. `rm`, `ssh`, `rsync`, `docker`, `kubectl`, `chmod`, `kill`, `xargs`, `sudo` and Ghostscript (`gs`) are left off on purpose, a few document tools count only in a form that runs no code (`isEverydayInvocation`: no `pandoc` filter or non-everyday PDF engine however the option is abbreviated, `player-one-docs pptx build` only when it names the deck script it runs, as `node deck.mjs` does, no `ocrmypdf --plugin`), and `find -exec` asks. A leading assignment to a variable that chooses what runs (`PATH`, `LD_PRELOAD`, `PLAYER_ONE_DOCS_PYTHON` and the rest of `host-env-security-policy.json`) asks. |
| Everything (`everything`) | Anything, including reading another process without the Vault grant. |
| Custom | Not a fourth policy: the UI's name for a preset plus individual changes (a program blocked on the Permissions tab, a tool allowed or denied on the Tools sub-tab), shown as "Custom (from Most things)". |

### The agent confirms a recursive forced delete itself

A recursive forced delete, `rm` with both a recursive and a force flag anywhere in the line (`isRecursiveForceDelete` and the text scans beside it), is confirmed by the agent itself in every mode, attended or not, before anything else (operator rulings of 2026-10-20). The gate is `runtime/src/agents/exec-confirm/`: `classes.ts` lists the confirm classes (a recursive forced delete is the only one; `find -delete`, `git clean -fdx`, `chmod -R` or `dd` would each be one more entry), and `gate.ts` decides.

- **First call.** The command does not run and no card is raised. exec answers `confirm-required` (`result.ts`): the class, each target resolved against the working directory (a `cd` earlier in the line followed, globs listed, `$NAME`, `${NAME:-word}` and `~` expanded where that needs no running, anything else listed as unresolved with the reason), and for each target what it is (lstat), where a link leads (readlink, realpath), what the delete would actually remove, whether that is inside the agent's workspace, how much is under it (a walk bounded by entries and a deadline) and what git would lose (read from the index file, never by running git, since a repository's own config can name a hook `git status` would run). It adds a checklist and a one-time token.
- **Token.** In memory only (`tokens.ts`), bound to the exact command text, the working directory, the session and run, the class and a fingerprint of the targets (device and inode, link destinations, the glob's matches). It lasts two minutes and is spent the first time it is presented, matching or not. A session keeps at most 16 live tokens, retiring its own oldest, so it cannot retire another session's.
- **Second call.** exec takes `confirm` (the token) and `reason`. A token that is valid and unchanged lets the command on to the ordinary gates exactly as any other command: under Everything it runs; where the mode asks the operator about it (an allowlist miss, `ask=always`), the card follows. Anything changed gets a fresh `confirm-required` saying why the old token was not taken. A card answered later checks the targets once more before the command runs.
- **Unattended.** A run with nobody to ask confirms and runs under Everything; in a mode that would ask the operator it is refused at once, the refusal naming both steps.
- **Hard stops** (`hard-stops.ts`), refused whatever the token or the allowlist says: the filesystem root, any user's home folder (the account database's homes and anything directly under `/home` or `/Users`), Player One's state directory and config home, Player One's own installation and its `node_modules`, a protected path (`infra/agent-protected-path.ts`), and a target inside the workspace that a symlink takes out of it. A target that is one of these or holds one is stopped, as is a pattern that could match one. The check reads the path as written, what the delete really removes, and its device and inode (`anchor-identity.ts`), so a bind mount or a case variant of an anchor is stopped too. Operands that are only known when the line runs are not stopped: they are listed as unresolved and the agent is told to take extra care.
- **Git facts** come from the index file, read with a 32 MiB cap, each name capped at 4 KiB, and parsed in slices that yield to the event loop and stop at the facts' deadline (`git-index.ts`).
- **Record.** A confirmed command that runs logs one `exec-confirmed-run` line (class, target summary, reason) and writes a passive `exec-confirmed` system entry, which the chat shows as **Confirmed delete** with the command and the reason (`record.ts`). The reason is cleaned where it enters (`reason.ts`): one line, no control or format characters, at most 300 characters.

The gate runs where the old question did: under a permission mode, on this computer outside a jail, and not for `elevated: "full"`, which bypasses every approval.

Modes are stored in `exec-approvals.json` under the config home (`resolveExecApprovalsPath`), not in `1p.json`: `defaults.mode` is the site default and `agents.<id>.mode` an agent's own, read agent first by `resolveExecPermissionMode` in `runtime/src/infra/exec-approvals.ts`. Programs answered Always, and programs the operator blocked (`blocked: true`, never run however invoked), are entries in `agents.<id>.allowlist`. A mode speaks only for commands that run on this computer outside a jail: a sandboxed agent is governed by its jail, and a command sent to a paired computer by Sidekick's access level. With no stored mode the gate behaves as it did before modes existed. A new instance starts on Most things (`NEW_INSTANCE_PERMISSION_MODE`). The operator sets an agent's mode on its Permissions section (`/agents/<id>/settings/permissions`, under Settings), which also lists allowed and blocked programs and changes the site default for every agent without a setting of its own. It reads and writes the whole file through `exec.approvals.get` and `exec.approvals.set` with a hash check, and both are admin-scoped (`ADMIN_METHOD_PREFIXES` in `runtime/src/gateway/method-scopes.ts`).

Before modes, a command that named no host skipped the gate entirely, so switching the gate on everywhere would have raised a card for every `head`. The boot-once migration `runtime/src/migrations/2026-09-24-exec-permission-modes.ts` therefore stamps each instance with the mode matching what it already did, before any command runs. The implicit path (no exec host, no sandbox runtime) and mixed instances become Everything. An explicit gateway host is read the way the old gate read it: security `full` or ask `off` is Everything, and an allowlist asking on a miss, ask `always` or security `deny` is Conservative, with its allow entries kept. Sandboxed and node-host agents get no mode of their own. An instance with no session transcript and no exec settings is new and gets Most things. The stamp writes only `exec-approvals.json`, leaving the config's `tools.exec` keys for a rollback, and adopts a file that already carries a site default untouched.

### How a line is judged

`parseShellCommand` in `runtime/src/infra/exec-shell-parser.ts` is the gate's one reading of a POSIX line, and it returns every simple command the shell would run: each part of a chain or pipe, the commands inside `$(...)` and backquotes, loop, `if` and `case` bodies, with redirects lifted off the words and leading `NAME=value` assignments not read as the program. Builtins that run no program (`cd`, `true`, `:`, `read`, `export` and the other declarations with plain arguments, `command -v`) pass in every mode, while an assignment to an exec-affecting name such as `PATH` or `LD_PRELOAD` asks. Every program in the line is judged, and the card names each one nothing allows yet, so `cd dir && weasyprint a.html a.pdf` asks about `weasyprint`. A shape the parser will not read (a subshell, background `&`, `$'...'`, process substitution, arithmetic or a subscript that evaluates a variable) asks, with no Always. The parse only decides: what runs is the command exactly as the agent wrote it, heredoc bodies, globs and variables included. Until 0.3.268 an allowed line was rebuilt from its parsed words, which lost heredoc bodies and quoted globs into literals.

### The card

A command that asks raises a typed `exec-approval` entry in the chat whose turn raised it, drawn by `ui/src/components/chat/ExecApprovalCard.tsx`: "Can Nova use Python?", the command, Once, Always and No, and a link to the Permissions tab. Once runs it this time. Always saves each program the card asked about by name, with any arguments and for good, interpreters included, and is offered only when that save would stop the identical line asking again (`planAllowAlways`, `execApprovalAllowedDecisions`). A recursive forced delete the agent has confirmed is asked as "Can Nova delete build/?", with Always worded as what it saves, **Always allow rm**, and a note saying exactly what that keeps: from then on Nova runs `rm` in any form without asking the operator, while a recursive forced delete still needs Nova's own confirmation and the hard stops still apply. One owner words it for every surface, `describeAlwaysChoice` in `runtime/src/infra/exec-approval-reply.ts` (the card, the notifications panel, the chat buttons, Telegram's buttons and the `/approve` message; the UI's copy in `ui/src/lib/execApprovalQuestion.ts` is pinned by `exec-approval-question.ui-parity.test.ts`). No means not this time; blocking a program for good is done on the Permissions tab. Under a mode the card can be answered for 30 minutes (`PERMISSION_APPROVAL_WINDOW_MS`); without one the older five-minute window applies (`DEFAULT_EXEC_APPROVAL_TIMEOUT_MS`). The card waits quietly in its chat, and the bell takes it up only after two minutes (`APPROVAL_QUIET_MS` in `ui/src/gateway/execApprovals.ts`). Only a live chat turn can answer a card, so a scheduled run, a job worker, a subagent or a voice call that meets a question is refused with a message naming the gate that asked, rather than left holding a card nobody sees.

Since 0.3.267 a turn the operator started on a channel that shows buttons (Telegram, Discord, Slack) is asked in that same chat with the same three buttons, with no `execApprovals` config needed (`runtime/src/infra/exec-approval-chat.ts`). A press counts only from the operator's own identity on that channel and answers through `exec.approval.resolve`, as the web card does, and however the question is answered the message is edited to drop the buttons and mark how it ended. A chat that gets no buttons is pointed to Player One with one line. An explicit `execApprovals.enabled` on the channel or account still decides: `false` turns the buttons off, and `true` hands the channel to its own approval client.

### What agents cannot change

Agents never change permissions, their own or another agent's, in any mode, and three guards refuse it in the canon's words (`describePermissionChange`). The file tools (`write`, `edit`, `apply_patch` and the workspace file tools) refuse any change to `exec-approvals.json`, `plugin-state.json`, an agent record (`agents/<id>/agent.json`) or `jobs/orchestration.db` (`runtime/src/gateway/player-one-registrations/tool-deny.ts`), beside the older guard on the config file. Under a mode, `exec` refuses a line that would write one of those files or the config (`runtime/src/infra/exec-permission-files.ts`): a redirect onto one, a program that changes the files it is given, a script with a write call in a line that names one, or the CLI's own writes (`1p config set`, `1p gateway call config.patch` and the like). Reads pass, and a line that hides its target is refused only when it names one of the files. `config.set`, `config.patch`, `config.apply` and `site_admin update_config` refuse an agent's write that changes `channels.<ch>.execApprovals` or `channels.<ch>.accounts.<acc>.execApprovals` (`changedChannelExecApprovalsPaths`), because that setting switches an approval client on; the operator's own writes are unaffected.

An agent that needs more access asks instead. `permission_request` (`runtime/src/agents/tools/permission-request-tool.ts`, vocabulary in `runtime/src/canon/permission-requests.ts`) asks for a mode or tools, for itself or another agent, or for a sandboxed agent's workspace shares or admin right, and the `models` tool raises the same kind of request for an instance model default. Only the operator's own chats may ask. The operator answers on a card in the asking chat (`ui/src/components/permissions/PermissionRequestCard.tsx`), and an approval is applied as one change. A request waits the same 30 minutes and reaches the bell after two, and one agent may have five waiting at once. Requests are held in memory, so a restart expires them with nothing changed. The operator's side is `permission.request.list` and `permission.request.resolve`.

### Saving output to a file

`exec` also takes `outputFile` (#883, 0.3.268): a path inside the workspace, relative to `workdir`, that receives the command's whole stdout byte for byte instead of the tool result, which keeps only the last 200,000 characters. The result names the file, its size and its first 200 characters, and stderr is still shown. It exists for output too large to read inline, such as a connected `gws` command returning an attachment as base64. It is refused with `pty`, `vaultImport` or `host=node`, for a path outside the workspace, and onto a symbolic link or a directory (`runtime/src/agents/bash-tools.exec-output-file.ts`).

## Related

- [Prompt assembly and instruction scopes](prompt-assembly.md)
- [Skills mechanism](skills.md)
- [Plugin SDK and extensions](plugins-and-extensions.md)
- [Configuration](configuration.md)
- [Agents and Forge](../subsystems/agents.md)
- [Sandboxed agents](../subsystems/sandbox.md)
- [Tools and toolsets reference](../reference/tools.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- Customer page: [Agents](https://docs.1p.dev/parts/agents/)
