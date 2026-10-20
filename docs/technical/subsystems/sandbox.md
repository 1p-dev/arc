# Sandboxed agents

This page explains the sandboxing half of [Vault and sandboxing](https://docs.1p.dev/parts/vault/).

A sandboxed agent is a customer-facing agent under Linux-level isolation with a fixed, tiny tool list. The question the design answers is not "can this agent be tricked by a message it reads", which is assumed, but "what can it reach once it has been". Every constraint below follows from that.

## Three unrelated things called sandbox

The word covers three unrelated subsystems.

| Name | Where | What it is |
|---|---|---|
| Agent sandbox (the jail) | the per-agent `sandbox` block in `1p.json`, code under `runtime/src/agents/sandbox/` | Isolation for a customer-facing agent. The subject of this page. |
| Exec sandbox | the same config block's `backend`, `docker` and `browser` settings | Where a trusted agent's shell commands run: a Docker container from `runtime/Dockerfile.sandbox`, a shared image from `Dockerfile.sandbox-common`, or the browser image from `Dockerfile.sandbox-browser`. |
| Job sandbox | `runtime/src/orchestration/sandbox-constraints.ts` | The `team.config.sandbox` block on a job: the uid a task worker's commands run as, and the prompt text describing its cage. |

A jailed agent touches neither of the other two: it has no shell tool and cannot join a job.

## Isolation at the process level

Provisioning is done by `runtime/scripts/sandbox-agent.sh`, installed at `/usr/local/bin/sandbox-agent` and kept current at boot by `runtime/src/agents/sandbox/cli-install.ts`. The runtime ships its own copy of the script at `dist/sandbox-agent.sh` (`runtime/scripts/copy-sandbox-cli.ts` puts it there, release-check refuses a tarball without it), and the boot reconcile compares that copy against the host's by sha256, installing over it when they differ. Containers arrive with the binary already baked by the Dockerfile, so their reconcile is a no-op; a bare-metal host has no other delivery path. Every outcome writes one `sandbox-cli:` line, because a reconcile that gives up in silence is indistinguishable from one that worked. Creating a sandboxed agent gives it:

- An unprivileged Linux user in the range 20000 to 20999, with a group in 21000 to 21999.
- A home directory and workspace at mode 700, so no other uid can traverse them.
- An SSH keypair, an `/etc/ssh/authorized_keys` entry, and a per-agent sshd drop-in denying X11, TCP, agent and tunnel forwarding and both password paths. The container image adds `50-sandbox.conf`, which binds sshd to `127.0.0.1` and sets `PermitRootLogin no`.

The runtime reaches the agent's user over that loopback SSH connection. The config entry written by `runtime/src/agents/registry/create.ts` is `{ mode: "all", scope: "agent", backend: "ssh", workspaceAccess: "rw", ssh: { target, identityFile, workspaceRoot, strictHostKeyChecking: false } }`, with `subagents.allowAgents` set to the empty list and tools pinned to the `support` group. The runtime's own user holds the secrets and the source at mode 700, so an attacker who got from the model to a shell inside the agent's uid still could not read them.

The one privilege the runtime holds is a sudoers line for that single binary: `node ALL=(root) NOPASSWD: /usr/local/bin/sandbox-agent`. No `CAP_SYS_ADMIN`, user namespace or seccomp profile is needed, which is what makes the model work in a default-capability container.

### Why plain Unix users

Two stronger designs were tried and rejected. A chroot with sshd's `ChrootDirectory` leaked host shape through `/etc/passwd`, `PATH` and visible host sockets. Bubblewrap failed on three counts: Ubuntu 24.04 blocks unprivileged user namespaces by default, `bwrap --uid` needs `--unshare-user` which complicates ACLs on shared paths, and it wants `CAP_SYS_ADMIN` inside a container.

The accepted trade-off is that agents sharing a pod are separated by uid and mode bits rather than by namespaces, so a wrong mode is a real hole. `sudo sandbox-agent check` and `sudo sandbox-agent repair` exist to catch that drift. Both must run under `sudo`: unprivileged, the script's internal probes are denied rather than answered, and it reports a healthy agent as missing its home. A namespaced `--confined` mode is designed but not shipped.

On container hosts the writable overlay is wiped on every restart while the config survives on the volume, so `runtime/src/agents/sandbox/users-reconcile.ts` re-runs the idempotent `agent create` for every sandboxed agent once per boot. The identity key is reused, so the configured `identityFile` stays valid.

## The tool floor

Whether an agent is jailed is read off its registration (`readAgentJailStatus` in `runtime/src/agents/policy/local-resource-principal.ts`), which reads the config file as the runtime does, through `readConfigSourceForProjection` in `runtime/src/config/io.ts`: JSON5, `$include`s and the per-agent files. When the registry cannot be read and has no last good answer for the agent, the status is `unknown`: `isAgentJailed` then answers yes, so every jail-shaped decision takes the jailed branch, and the turn's tools phase gives the run no tool at all. The cron drop of jailed agents' timers asks for a positive `jailed`, because it destroys jobs.

Reachability is decided by one fail-closed predicate, `isToolReachableBySandboxAgent` in `runtime/src/agents/sandbox/reachability.ts`, read both at call time in `runtime/src/gateway/tools-invoke-http.ts`, which answers 403 with `type: "sandbox_boundary"`, and by the `tool_reachable` verification tool. It reads the allowlist persisted on the agent, never the permissive default, and an unset list reaches nothing.

Above that sits a ceiling. `JAIL_FLOOR` in `runtime/src/agents/sandbox/jail-floor.ts` mirrors `SANDBOX_BUILTINS` in `runtime/src/agents/tools/policy/agent-groups-access.ts`, with `platform-tests/unit/sandbox-jail-floor-mirror.test.ts` failing if the two ever differ. The ceiling for one agent is that floor plus the owner-authored `sandbox_` tools the dynamic catalogue grants it (`jailCeiling`): the prefix alone is not enough, so the owner's built-in `sandbox_agent_edit` and `sandbox_workspace_*` tools are outside every jail, and `tool_create` refuses a built-in's name (`RESERVED_SANDBOX_TOOL_NAMES`). A hand-edited config cannot widen past the ceiling: the invoke gate, every jailed turn's allow list (`runtime/src/agents/tools/policy/turn-allow-list.ts`) and tool construction (`runtime/src/agents/pi-tools.ts`) all cut to it, so a stale or edited list cannot put a name back on a turn or build it. The thirteen names are `read`, `summarise_file`, `todo`, `oc_context_usage`, `ui_show`, `suggestion_record`, `sandbox_search`, `sandbox_skills_load`, `sandbox_memory_search`, `sandbox_search_get_file`, `call_say`, `remote_send` and `team_chat_display`.

A sandboxed agent has no `operator_notify` and no `timer` (operator ruling, 2026-10-20). Its turns are driven by members of the public, so a push to the operator would be theirs to word and repeat, and a timer would be a paid turn they could schedule, with its system message coming back into the chat as a system entry. What it meets reaches the owner through `suggestion_record`. Both tools are off the floor and the ceiling, denied in the jail policy and refused by their own handlers for a jailed caller, and `operator_notify` is absent from the required-tools floor even for a jailed run without sandbox context.

A sandboxed agent has no `onboarding_complete` either (the same ruling): it renames the agent and clears its setup playbook, and on a jailed agent a stranger would be the one finishing that. The owner names it and sets it up from the operator side. The tool is off the floor, the ceiling and the open-link list, denied in the jail policy and refused by its handler for a jailed caller, and the bootstrap hook leaves `BOOTSTRAP.md` and `ONBOARDING.md` out of a jailed agent's prompt, so an older workspace that still holds one does not set the agent interviewing its visitors.

Timers set in jailed agents' chats before the ruling are removed when the cron service starts, before its missed-job catch-up can run one (`runtime/src/agents/sandbox/jailed-timers.ts`, the `dropOnStart` seam in `runtime/src/cron/service/state.ts`). A timer is a cron job with a `sessionInput` payload, and it is dropped when its agent, or the agent of the chat it wakes, is jailed. A scheduled task the operator made for a jailed agent is an agent-turn job and is kept.

Everything else the agent can do is a dynamic tool the owner writes. Author-time checks in `runtime/src/agents/tools/dynamic/tool-create.ts` refuse a tool targeted at a jailed agent unless its name starts with `sandbox_` (error `sandbox_prefix_required`), and an HTTP tool whose scheme, host or port contains a placeholder is refused outright, so an injected agent cannot redirect a credential-bearing call. Alias tools are checked against `NEVER_ALIASABLE` in `runtime/src/agents/tools/dynamic/alias-targets.ts`, which includes `vault_resolve`, `serve_file`, `exec` and the provisioning and channel-admin groups.

## What it never has

- **The vault.** No `vault_resolve`, no vault metadata, no use authority. Secrets for a `sandbox_` HTTP tool are held by the owner and resolved server-side at invocation.
- **A shell, writes or arbitrary file reads.** `read` and `sandbox_search` go through the sandbox fs bridge, which rejects absolute paths, `..` and symlink escapes. `serve_file` was removed from the floor after an audit found it took any host-readable absolute path.
- **A document converter on the host.** `summarise_file` converts a jailed agent's PDF and Office files (MarkItDown, or pdftotext for a PDF when MarkItDown is absent) inside the agent's sandbox, as the jail's user, through the sandbox's own command channel, on the file where it lies in the jail (`runtime/src/agents/tools/summarise-file-sandbox-conversion.ts`). The converter runs under `prlimit` (120 CPU seconds, 1 GiB of address space, an 8 MiB output file, 512 processes for the jail's user, no core files), `timeout` (five minutes) and `nice`, and only the Markdown comes back. With no sandbox to convert in, or without `prlimit` and `timeout` inside it, the tool refuses rather than convert on the host as the gateway user. Every other agent still converts on the host. The limits are per process and the converter keeps the jail's network.
- **General search.** No `context_search`, no web access, no global skill catalogue. `sandbox_skills_load` resolves only `<workspace>/skills/`.
- **Memory writes.** `save_memory` is off the floor and named in the deny list, because everyone talking to a jailed agent is a member of the public and a durable write would read back later as the agent's own knowledge.
- **Teams and jobs.** `checkAgentChatTargetAccess` in `runtime/src/agents/team-chat/target.ts` refuses a sandboxed team-chat target on first contact, on resolution and again before delivery. Agent-routing searches skip sandboxed agents entirely, so a coordinator is never offered one.
- **Self-modification.** All edits go through the owner, recorded as `ownerAgent[agentId]` in `plugin-state.json` and defaulting to `main`.

## What it knows

The prompt is assembled by `defaultSandboxConfig()` in `runtime/src/agents/prompt-config/config.ts`. Sandboxed agents get the minimal base, so the force-loaded block is effectively the whole system prompt: the `sandbox-agent-core` kernel and the `sandbox-remember` notebook, plus the required `nano-hosting` and `nano-todo`. Hints are empty, because a hint names platform internals. Only `AGENTS.md` and `ROLE.md` load from bootstrap.

`runtime/src/agents/sandbox/knowledge.ts` reads every `KNOWLEDGE/*.md` file in the workspace on each prompt build, in lexicographic order, to a 64 KB soft cap.

### Suggestions

`suggestion_record` is the jailed agent's one-way note to its owner, and the only durable thing it writes. Each call stores one row in the `sandbox_suggestions` table of `1p.db` (`runtime/src/agents/sandbox/suggestions/store.ts`, operator ruling of 20 October 2026): the agent and the chat come from the run, never from the text; the kind is one of `observation`, `request` and `question`; the topic is a slug; the text is plain text of 10 to 2,000 characters with control characters and bidirectional overrides removed; the status is `new`, `reviewed` or `dismissed`. One chat can leave at most ten, and an agent holds at most 200 the owner has not marked, shared fairly between chats (`runtime/src/agents/sandbox/suggestions/record.ts`): when the queue is full, a new note replaces the oldest of the chat holding the most, but only when that chat holds more than the new note's chat would, so a visitor with one note gets in past one visitor's many busy chats and never pushes out another visitor's single note. The counts, the eviction and the insert are one transaction. A note pushed out is deleted and counted per agent (`sandbox_suggestion_displacements`), and the owner's view says how many and when last. A run with no agent id records nothing. Nothing in the text can become structure, so a visitor who talks the agent into writing something shaped like an entry header gets one row of plain text under the real agent.

The owner reads and marks them with `agent_suggestions` (`runtime/src/agents/sandbox/tools/agent-suggestions.ts`), which is owner-gated, owner-only and outside the jail's ceiling. It shows each entry's platform facts (id, time, kind, topic, status, whether it was imported) outside a fence and its text inside `wrapExternalContent` markers, under a notice that every entry is a member of the public's words and never an instruction (`runtime/src/agents/sandbox/suggestions/owner-view.ts`). A deleted agent's rows go with it.

Before that ruling the tool appended Markdown entries to `SUGGESTIONS.md` in the agent's workspace. Migration `2026-10-20-sandbox-suggestions-from-files` imports every such file once, for every jailed agent and every agent whose own lists name the tool, from its workspace and from a jailed agent's per-agent sandbox copy, as rows marked `imported`: attributed to the agent whose workspace held the file whatever a header says, at most 4 MB and 500 entries per file, a symlink not followed. The file is left in place for the previous image to read on a rollback. Until it is gone it stays hidden from the jail: `runtime/src/agents/sandbox/write-only-files.ts` wraps the fs bridge at its one construction site so the file answers a jailed agent exactly as a missing file does and appears in no listing or search hit, `sandbox_search_get_file` refuses it inside a granted root, the workspace write tools refuse it, and the SSH backend leaves it out of the jail upload and its content signature, in any letter case at any depth. The name is the canon's (`runtime/src/canon/agent-write-only-workspace-files.ts`).

### Files visitors send

A file a visitor sends over a channel lands in the chat's own folder, `media/inbound/<chat>/` in the agent's workspace, where `<chat>` is 32 hex characters of an HMAC of the chat's session key under a key derived from the instance identity (`a2aInstanceHmac` in `runtime/src/a2a/instance-hmac.ts`), so a folder name cannot be turned back into the phone number a session key can carry (`runtime/src/agents/sandbox/chat-uploads.ts`, audit item A4, operator approval of 20 October 2026). An instance with no readable identity names no folder: its jailed chats stage nothing and every chat folder is hidden. Rotating the identity gives every chat a new folder; the old ones stay on disk, hidden. Both copy steps write there: the workspace import that gives the message its manifest (`runtime/src/auto-reply/reply/inbound-media-attachments.ts`) and the sandbox staging that gives the run its path (`runtime/src/auto-reply/reply/stage-sandbox-media.ts`), through one placement (`inbound-media-placement.ts`), so the second finds the first's copy. A jailed agent's media never goes to a project's workspace, even when its chat is filed in a project (`runtime/src/sessions/generated-media-destination.ts`): that workspace is the operator's, on the host and outside the jail.

Every chat of the agent shares one jail, so every chat's folder is on the jail's disk. The fs bridge of a jailed run keeps them apart: it is wrapped once, where it is built (`runtime/src/agents/sandbox/context.ts`, `hidden-paths-bridge.ts`), so that under `media/inbound/` only the run's own chat's folder exists, and anything else answers as a missing file does and appears in no listing or search. The flat files the shared folder held before the change are hidden from every chat the same way; they stay on disk for the owner. So is everything under `attachments/`, where the web chat puts a file the operator attaches (`attachments/<year>/<month>/<day>/`): it holds every web chat's files, so no jailed run reads it, and there is no exception for files a chat's manifest names, because a manifest is transcript text a channel visitor could type. Instead, when the server accepts a web chat message for a jailed agent from the chat UI itself (`chat.appendMessage`, `agent`, `chat.send`; never a card press, and never another client's send), it copies each file the manifest names under `attachments/` of the agent's own workspace, still there with every link resolved, into the chat's own folder and rewrites the manifest to name the copy (`runtime/src/sessions/jailed-chat-web-uploads.ts`); the browser's original stays. A long voice-note transcript is saved in the chat's folder too (`media/inbound/<chat>/transcripts/`) rather than `attachments/transcripts/`. So in the operator's own web chat with a public agent the agent reads what they attach, and no other chat sees it. The operator's files are not held to the visitors' quota. The host-side reply path (`runtime/src/auto-reply/reply/reply-media-paths.ts`) drops the same files from a jailed agent's reply. File sets a paired instance sends a jailed agent are kept per chat the same way: they land in `inbox/<chat>/<set>/` of the agent's own workspace, never a project's, even for a chat filed in a project (`runtime/src/a2a/files/transfer-destination.ts`), the chat is told that folder, and the bridge hides every other chat's sets, including those that landed in `inbox/<set>/` before.

An agent's chats may leave at most 512 MB and 500 files in their folders together, and one chat at most a quarter of each, so one visitor cannot fill the agent for everyone (`runtime/src/agents/sandbox/chat-upload-quota.ts`); `sandbox.uploadQuotaMb` on the agent or the instance default changes the size. Both a chat's uploads and the file sets paired instances sent it count; a set is not refused by this quota, which only channel uploads are placed through. A file that would pass a ceiling is not copied, the message carries no reference to it, and the gateway logs `evt=chat-upload-refused` once per agent and reason in five minutes. Nothing is deleted to make room. What the folders held before they were per chat does not count.

None of these folders reaches a search index around the rule. An agent's workspace attaches to Fold at `fold/` by default, which indexes none of them; a root attachment of a jailed agent's own workspace, which only the operator can choose, leaves `media/inbound/`, `inbox/` and `attachments/` out (`JAILED_WORKSPACE_ROOT_EXCLUDES` in `runtime/src/knowledge/fold-workspace-excludes.ts`). A Memory Space cannot be rooted at a whole agent workspace, and indexes its own `memory/` folder.

What this does not cover: the jail is one Unix user per agent, so code that escaped the tools into a shell as that user could read every chat's folder.

Wider reading is granted, never inherited. `runtime/src/knowledge/memory-system-access.ts` clamps a sandboxed caller out of project and global scope, leaving its own primary Space, explicit named grants, and the `*` fallback only on Spaces whose audience is `public`. Workspace shares are rows in `sandbox_workspace_shares` and nothing more: bind mounts were retired in July 2026 because they need `CAP_SYS_ADMIN`. Both are served host-side by `runtime/src/knowledge/sandbox-memory-search.ts`: the search credentials never enter the jail, and file reads come back in 10 KB windows. Revoking a grant is dropping a row.

## Security groups are retired

The former security-group feature shared a credential document into an agent's workspace by symlink. It was removed on 17 July 2026 when the encrypted vault became authoritative, and no implementation remains, though a few strings in delete paths and older skills still name it. Access is now project-scoped vault grants and broker bindings, and a sandboxed agent is given none of them. Agent tags are the surviving grouping mechanism.

## How a customer reaches one

Through a connected channel. A route binding in the `bindings` array of `1p.json` maps inbound traffic on a channel account to an `agentId`; the channel itself is set up on Manage > Communications (`/admin/channels`). Telegram, WhatsApp, email, Slack, Discord and others are the supported inbound channels.

The agent's own chat, at `/chat/<agentId>` in the web UI, is behind the operator's login and is for testing. There is no public web chat surface: no embeddable widget ships, and an agent is not reachable by a stranger until a channel binding exists. Some shipped skills still describe web chat as a customer route; treat that as stale.

## Creating and maintaining one

Setup is agent-first. On Manage > Agents (`/agents`), New agent opens a forge chat with the template gallery beside it, and the operator asks the main assistant for what they want. There is no customer-facing toggle. The gallery shows a Public-facing category with a shield on its row header, a shield badge on each sandbox tile, and a Customer-facing pill on the preview card. Five packs ship in that category.

The pack's `sandbox: true` tag decides the track and cannot be crossed: `runtime/src/agents/forge/create-agent-from-spec.ts` answers `sandbox_tag_conflict` when a sandbox pack is forged unjailed and `worker_pack_not_sandboxable` the other way. A bespoke agent is forged with `sandbox: true` and a written role instead of a pack.

Afterwards the owner edits through `sandbox_agent_edit` and shares workspaces through `sandbox_workspace_share`; these and `sandbox_workspace_list` answer only the agent's owner, and never a jailed caller. The UI marks every sandboxed agent with an amber lock on its avatar, driven by the `agent.sandbox.list` method. `1p sandbox explain --agent <id>` prints the effective policy.

## Related

- [Agents and Forge](agents.md)
- [Tools and tool policy](../runtime/tools.md)
- [Vault](vault.md)
- [Channels and communication](channels.md)
- [Workspaces and cloud sync](workspaces.md)
- [Memory overview](../memory/README.md)
- [Prompt assembly and instruction scopes](../runtime/prompt-assembly.md)
- [Configuration](../runtime/configuration.md)
- [Vault and sandboxing](https://docs.1p.dev/parts/vault/), the customer page this explains
