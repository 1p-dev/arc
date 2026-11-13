# Arc

Arc is Player One's way to run a long project as an organisation of agent sessions. The operator leads from a main chat; managers below plan their parts and hand work down; workers each do one task; specialists such as a planner hold one subject. An arc is local to one installation, and each project's record is kept apart from it, in an arc-repo: a git repository that a colleague with their own Player One can work from an arc of their own. The design is in [private-repo/1p/plans/arc/PLAN.md](https://github.com/example-org/private-repo/blob/main/1p/plans/arc/PLAN.md) and its sections.

Most of Arc is skills. The runtime gives a session sight of and authority over what is below it, a place in a team, a stop that holds, a journal, pins and locks; how an organisation is founded, staffed, briefed, run, stopped and recovered is written in the `arc-*` skills, and changing how an arc behaves is usually a skill change. This page says which is which and where each part lives.

An arc's parts are divisions, one for each part of the work, a site or an event, and the runtime still calls a division a team: `arcTeam` below, the `team-<id>` ids and folders and the journal's `team` filter all name a division, until the runtime's names change after the 4.0.25 tag ([the task](https://github.com/example-org/private-repo/blob/main/1p/tasks/arc-divisions-runtime-names.md)). Inside a division, a team is a group of workers under one lead, which the runtime does not record: it is a `<team name>-team.md` directive pinned to its members (`arc-new-team`). A core team is the advisory group of agents on the Teams page ([Teams](teams.md)), kept on a session as `team`. And team chat (`runtime/src/agents/team-chat/`) and the UI's team tree are older names for messages between sessions and the tree of who started whom. None of them reads another.

## The skills

`arc-router` (`runtime/assets/skills/arc-router/SKILL.md`) is the searchable entry: what Arc is, when work is an arc and when a chat, a helper or a job fits better, and which skill does what. The main agent loads it by name with no search first, because its force-loaded `nano-main-router` (`runtime/assets/skills-agent/main/`) has an Arc section saying so, the one exception to the loop's default first call: the router is what a search would find, and the search would bring tens of thousands of characters with it. The rest are hidden children in `runtime/assets/skill-data/`, each naming the next when its job starts:

| Skill | For |
|---|---|
| `arc-common` | Every session, pinned beside its role skill: focused context, files over messages, how to refer to things, the tools |
| `arc-manager`, `arc-worker` | The role skills, pinned for life; the main chat is a manager |
| `arc-planner` | The planner's speciality, on top of `arc-worker` |
| `arc-ombudsman` | The ombudsman's speciality, on top of `arc-worker`: concerns from any session, its register, routing and follow-up, and the operator for what is serious |
| `arc-overview`, `arc-setup` | What an arc can do and how to fit one to its operator; setting a new one up from the main chat: the interview first, a chat or a job offered for one piece of work, a layout of divisions the operator confirms before anything is built, the arc's memory space, an agent for each role and a model plan |
| `arc-new-team`, `arc-clone-division`, `arc-hand-down` | Founding a division, its teams and its memory space, and adding to it; cloning a division, filled by the same agents; handing a task down, with the memory spaces its worker uses, its model taken from the model plan and its effort chosen for the work, and taking back what comes up |
| `arc-repository` | The arc's own folder against a project's arc-repo, and the rule that nothing local goes in an arc-repo |
| `arc-coding` | Directing coders: one of Player One's agents on the coding profile, or a harness, each in a worktree of its own |
| `arc-stopping`, `arc-recovery`, `arc-close-team` | The gentle stop and the halt; deadlines, proof of life, replacement and waking; closing a division, or a team in it, when its work is done |
| `arc-deep-dive` | The operator talking straight to any session through the main chat |
| `arc-team-room` | The session that carries talk between this arc and colleagues' arcs on a shared project |

`platform-tests/unit/arc-skill-routes.test.ts` pins the routing rules each skill must carry where its session reads it.

## The arc toolset

The `arc` toolset (`runtime/src/agents/tools/registry/toolsets.ts`) is `journal`, `teammate`, `oc_subagents`, `timer`, `pins`, `teammate_send` and `lock`. A toolset grants nothing: its expansion is clamped to the agent's allowlist, and a member outside it is reported. `journal`, `pins`, `lock` and `timer` are loadable by every active agent (`TOOLS_ANY_ACTIVE`), never force-loaded or hinted, so an agent that never loads them sees no change, and none of the four is in `SUPPORT_TOOLS` or `SANDBOX_BUILTINS`. The spare one of `teammate` and `teammate_send` is dropped from the load ([Tools and tool policy](../runtime/tools.md#teammate-and-teammate_send)).

## The tree

`runtime/src/sessions/session-subtree.ts` is the one reader of a session's subtree for the tree tool, its authority checks, the branch stop and the journal's scope: `listSessionsBelow`, `listSessionsAbove`, `isSessionAncestor` and `createSessionAncestryCheck`, bounded at `MAX_LINEAGE_DEPTH` (8) levels either way. It reads from two sources on purpose:

- **Listing** reads the chat catalogue (`session_index`), through the range read the UI's team tree uses. The catalogue is a projection, so a stale row is a display problem.
- **Authority** reads the session store, climbing the stored `spawnedBy` and `parentSessionKey` links with `resolveLineageChain`, stamps not trusted. A catalogue row, a `rootSessionKey` or `spawnDepth` stamp and the shape of a key are claims that grant nothing. Ancestry fails closed: a session is never its own ancestor, a cycle refuses both sides, and a missing row, an unreadable store or a chain past eight levels answers no.

**Reach** (`runtime/src/agents/subagent-reach.ts`) is `descendants` for the operator's own sessions: any session below, at any depth, may be seen, steered and stopped. A sandboxed session, a turn a remote peer started, a chat another instance opened and a tool built without its run's facts (the HTTP `/tools/invoke` route) keep `children`, the rule before Arc.

**The tree tool** is `oc_subagents` (`runtime/src/agents/tools/subagents-tool.ts`), with actions `list`, `kill`, `steer`, `status` and `compact`. `list` with `below` or `above` (1 to 8) answers one line per session, with its kind, state, role, team, description and status line, and a `you:` line for the caller; `beside: true` lists the caller's manager's direct sessions. Without them `list` is the run list it always was. `status` with `message` sets the caller's own `SessionEntry.statusLine`, one line of at most 200 characters with secrets masked, shown to the sessions above. `compact` is the agent's own compaction ([Sessions](../runtime/sessions.md)).

## Positions and the hand-over

A position in a team is a label. `teammate` start takes `label`, refused while another session holds it, unless that session is below the caller and has ended, when its label moves to `<label>~<id>` and the new session takes the position. A replacement inherits the position's role and team unless the start names its own.

`teammate` start also takes what the new session should hold from its first model call: `pinnedFiles`, `pinnedText`, `skills` and `tools`. `runtime/src/agents/session-hand-over-apply.ts` applies them through the one pins service, recorded as the creator's, once the row exists and its project is set, before the first message is delivered and inside the start's rollback, so a file that cannot be read or a skill that does not resolve fails the start and leaves no session behind.

## Arc's teams and roles

In the code these are teams; the skills call each one a division.

- **`role`** is one core field, `SessionEntry.role`: free text of 1 to 64 characters (`runtime/src/sessions/session-role.ts`), with manager, worker and specialist the common words. What a role means is the reader's: for Arc, `isManagerRole` (case and surrounding space ignored) leads, and any other role is a worker (`arcRoleOf`). A row an older build wrote with `arcRole` is renamed to `role` once, at the sessions store's open, gated on its own `sessions_meta` marker (`renameArcRoleToRoleOnce` in `config/sessions/sessions-db.ts`).
- **`arcTeam`** is the team a session is a member of: a slug of 1 to 64 letters, digits, `.`, `_` and `-` that the founding manager makes (the skills use `team-` and four hex characters). `arcTeamsLed` is the team a session leads, never more than one. Both are written by `teammate` start (`runtime/src/sessions/arc-team-store.ts`) inside the start's rollback and kept across a reset. `arcTeamsLed` is a live-row field (`LIVE_ROW_OWNS` in `config/sessions/merge-load-state.ts`), so a run-end write of the run-start snapshot cannot put an old list back.
- **The founding rule** (`decideArcStartTeam` in `runtime/src/sessions/arc-team.ts`, pure): a team is the sessions a manager adds below it, led by that manager, and the top team is led by the main chat. The first start that names a team that is not the starter's own founds the team the starter leads; a start that names a second one is refused. Only a manager or the main chat founds a team or adds a manager to one; the main chat is a chat no session started, with no role, in no team by its own row or any row above it, so a `sessions_spawn` helper inside a team is not taken for one. Left out, a start goes into the team the manager it is placed under leads, else that manager's own team.
- **Inside an arc every start names its agent** (`refuseArcStartWithoutAgent`, called in `agents/team-chat/runtime.ts`): a start that names `arcTeam`, or whose starter is in a team, is refused without `agentId` before placement could choose one ([Teams](teams.md#placing-work)).
- **Where it shows.** The tree tool says `worker in team-ui` or `manager in team-arc, leads team-ui`, only for a row in a team or leading one. The gateway's team rows carry the role as `sessionRole`, because `role` on that row is its place in the group (`root` or `child`). The chat's pill (`ui/src/components/chat/SessionPlace.tsx`) shows only in an arc: Manager, Worker, or Main for a session that leads a team while in none.

## Stopping and halting

There are two stops, and the skills keep them apart (`arc-stopping`). The gentle stop is a message passed down the chain with `teammate`, and each session puts its own work down; it closes, moves and reverts nothing. The halt is `oc_subagents` `kill`, the emergency brake.

- **The branch stop** (`runtime/src/agents/session-branch-stop.ts`) runs the subagent registry's cascade, then sweeps every session the subtree lists, nearest level first so a manager stops before the sessions it could start again, each proved below by the stored links before anything is stopped. The listing is read a page at a time and never cut at a cap. A coding-harness session is skipped and named in the result (`skippedAcp`): cancelling a harness turn is not this path's to do. A stopped run ends with the abort reason `manager_stop` (`agents/abort-reason.ts`), is marked stopped for the chat, leaves "running" at once, and its row reads `killed`.
- **The halt** (`runtime/src/agents/session-branch-halt.ts`) follows the stop, so that it holds. Every session in the branch the stop reached, idle ones included, loses the wakes it set for itself (`session-wakes.ts`: its timers and its one-shot tasks with no person behind them; a recurring task or one a person asked for is left), its queued inputs and its background commands, and gets one `manager-stop` entry, read at its next model call, saying who stopped it and that its own manager's message resumes it. The row carries `haltedAt` and `haltedBy`. A finished session with nothing pending is left alone, so it does not read "halted" for good.
- **Resuming.** The halt is lifted when a message from the session's own manager starts its next turn, when the operator writes in its chat, and by a job resume (`liftSessionHalt`, `gateway/session-lifecycle-state.ts`). A timer or callback does not lift it. A halt leaves the session's lock claims held.

The journal has no stopped status, so the skills have a stopped task written as `waiting` with a note that starts "stopped".

## The journal

Every session in an arc writes short entries about what it is doing and has done, and managers read their branch.

- **The store** is a file of its own, `<stateDir>/journal.db` (`runtime/src/journal/database.ts`; schema in `player-one-db/journal-schema.ts`, `user_version` 2): WAL, `auto_vacuum = INCREMENTAL`. It is the one high-volume, turning-over table, so it never queues behind 1p.db's writer and its prune can give pages back without a vacuum of everything. Tables: `journal_entries`, `journal_files` and `journal_teams`, the last kept by two triggers from the entry's `teams` column. Agents' file tools are kept off it and its WAL (`infra/agent-protected-path.ts`), since a file tool that could write it could forge who wrote an entry.
- **Identity.** Who wrote an entry, its manager, its root, its role and its teams (its own, the one it leads and every team above it in the stored chain) come from the writer's session row (`journal/identity.ts`). Nothing a caller sends sets them; the tool refuses `team` and `role` on a write.
- **Limits** (`JOURNAL_LIMITS` in `journal/fields.ts`, the one validator): a note of 1,000 characters, 20 files of 512 characters, a task id of 128; statuses `active`, `waiting`, `blocked`, `completed` and `failed`; a page of 20 by default and 100 at most.
- **Reads** are bounded (`journal/query-plan.ts`): one driving index per read, the walk stopped at 2,000 rows (`JOURNAL_SCAN_ROWS`) with a cursor to resume on the index. The scope is `branch` (the reader and every session below it, the default), `tree` or `all`; a team read defaults to the reader's tree, because team ids are kept apart within an arc, not across the installation.
- **The tool** `journal` (`runtime/src/agents/tools/journal-tool.ts`) writes and reads for the calling session; a read page is capped at 24,000 bytes. The gateway's `journal.append` (WRITE) and `journal.query` (READ) are in `runtime/src/journal/rpc.ts`; they name the session they write for or read around, a param they do not take is refused by name, a page is at most 256,000 bytes, and `journal.query` with `team` and no `sessionKey` needs `scope: "all"`.
- **The prune** keeps the newest 50,000 entries (`JOURNAL_MAX_ENTRIES`), every session's counted. It runs as `journal-prune` on the gateway's maintenance scheduler every 10 minutes, held by the operator's pause like any task there, in batches of 100 that yield between them, and returns free pages in small incremental-vacuum steps. No write prunes.
- **Backups** leave `journal.db` behind (`runtime/src/backup/census.ts`): the work itself travels with the sessions and their transcripts.

## Pins

Pins are for every session, not only an arc's (operator, 2026-11-10: "it has nothing todo with arc, arc just uses it"). A pin is a file, a text, a skill or a tool that stays with a session through every compaction, with who pinned it and when.

- **One implementation**, `runtime/src/agents/pins/pins-service.ts`, owns listing, adding, removing, the sizes and the limits; the `pins` tool, `teammate` start and the gateway are thin callers. The record is `SessionEntry.pins` (pure rules in `sessions/session-pins.ts`), a live-row field. Ids are `file:<8 hex>`, `text:<8 hex>`, `skill:<name>` and `tool:<name>`.
- **Files and texts are the pin.** They are given in full at the start of the session's next run and again after every compaction, in one `pinned-files` entry (memory policy `omit`). A file path is relative to the session's workspace: the chat's project workspace when it has one, else the agent's (`resolvePinnedFilesRoot` in `sessions/pinned-files-root.ts`), and it is read confined to that workspace. A coding-harness session and a session on a CLI-backed model cannot hold files or texts, since their turns never pass through what delivers them.
- **A skill or a tool lives in its loader's store.** A skill pin is `skills_load` with `persistent` (`loadedSkills`), not sent again while the chat already holds its text ([Skills](../runtime/skills.md)); a tool pin is a `tools_load` (`loadedTools`), clamped to the agent's allowlist, and callable in the same turn. The `pins` entry only records who and when.
- **Limits** (checked when a pin is added, never at delivery): 20 files, texts and skills together (`MAX_PINS`), counting every skill in `loadedSkills`; refused past 150 KB together and warned past 64 KB, naming the three largest. Tools count towards neither. A file over 1 MiB is never read, and a text over 64 KB is refused, since it sits in the session row.
- **Who may pin.** The tool acts on the calling session only; a manager pins for a session through `teammate` start and tells it of any later change. Only a turn from inside the installation may pin (`agents/pins/turn-from-inside.ts`): the operator's own turn, a teammate, a timer, a notice or a flow, never a channel contact, a hook or isolated cron run, or an app on the API. A sandboxed session, a turn a remote peer started and a chat another instance opened hold no pins. The gateway's `pins.list` (READ), `pins.add` and `pins.remove` (ADMIN, like `sessions.patch`) are in `agents/pins/pins-rpc.ts`, and a pin made there is recorded as the operator's. They serve the chat settings modal's Pinned items tab (`ui/src/components/chat-settings/pinned/`), and for it `pins.list` also answers with the limits, why files or texts cannot reach the session, and the registered workspace folder a pinned path is relative to (`agents/pins/pins-operator-view.ts`); the tool's own list is unchanged.
- `nano-pins`, in every active agent's base layer (`NANO_BASELINE` in `agents/agent-profiles/layers.ts`), says what pins are and which tool manages them.

## Locks

The `lock` tool and the installation's lock pool are on their own page: [Locks](locks.md). Arc's managers say in their directives which lock a worker takes and when.

## What is skills only

These are settled designs with no runtime code; the skills hold them.

- **An arc and its arc-repos** (`arc-repository`). The arc is one installation's folder: `ARC.md` as its map (each arc-repo with its remote, each division with its id, status, memory space and room, the arc's memory space, the arc's rules, how the arc reaches the operator), the root files `managers.md`, `workers.md`, `coders.md` and `coding-setup.md`, `teams/team-<id>-<name>/`, `arc-repos/`, `work/` and `private/`. An arc-repo is portable, one per project by default, cloned at `arc-repos/<repo name>/`. An arc-repo holds only planning and orchestration: a finished product, code or not, lives outside it, and `ARC.md` and the task's report give its path. Nothing local goes in an arc-repo, file or commit message: no agent name, session key or label, team id, local path, journal entry or secret. A task is two files: the task in the arc-repo and its brief in the arc.
- **The research catalogue** (`arc-common`, `arc-repository`, `arc-setup`): `research/` in the arc's folder, made at setup and linked from `ARC.md`, with an `INDEX.md` of one line for each piece and a file for each, shared by every division whichever arc-repo it works on. A session reads the index before research that takes more than a quick look and files what took real effort; any session may add files and lines, and none rewrites another's. It is local, so what a project's colleagues need is copied into that arc-repo's own `research/`.
- **The workspace rule.** The arc is a folder in the project's workspace, because pins are read from the session's workspace and a session in a project reads its project's. `write` and `edit` resolve a relative path against the agent's own workspace, outside the arc, so `arc-common` has sessions write with `exec` or the `workspace_*` tools, and look around one folder at a time with `workspace_list_files`.
- **Working with colleagues** (`arc-team-room`): a separate session per multiplayer division carries the talk with colleagues' arcs over A2A and a shared page, so it stays out of the manager's and the main chat's context; only outcomes go into the arc-repo.
- **The deep dive** (`arc-deep-dive`): only the main chat starts one; it relays the operator's words with `teammate` send, and since a reply goes to the session that sent the message, a session two levels down answers the main chat with no new route. Its manager hears at the start and at the end.
- **Reaching the operator** (`arc-common`, `arc-setup`): what only the operator can do (a pairing code, a Vault grant, a sign-in, an approval) goes straight to them with `operator_notify`; `arc-setup` checks the operator's notification channel and writes how the arc reaches them in `ARC.md`.
- **The ombudsman** (`arc-ombudsman`, `arc-common`, `arc-setup`): a specialist the main chat starts in the top division at setup, labelled `<arc name>-ombudsman`, that any session tells a concern with `teammate_send` (or `teammate` send) by that label, past its own manager. It keeps `ombudsman/register.md` in the top division's arc-repo, closes, routes or raises each report, and takes a report about the main chat, or a serious one, to the operator with `operator_notify`, which it is started holding. Who reported is kept by convention, not by a guard: an arc is not a security boundary inside the team.
- **The interview** (`arc-setup`, `arc-overview`): before anything is built, the main chat asks what the operator is starting and what finished looks like, how big it will get, which agents must be designed, which models to use and how much to spend, and where finished work goes. The answer on models becomes the model plan in `managers.md`, which managers follow when they start an agent. For one piece of work it offers a chat or a job; otherwise it proposes a layout of divisions, their managers, the specialists and a rough size, and builds once the operator confirms it.
- **Divisions founded early** (`arc-manager`, `arc-new-team`): a part, site or event gets its division as soon as it is named, planning-only until it builds. Since a session leads one division, the main chat adds a manager for each, and that manager founds it. Something every division shares, such as legal or security, is a division of its own that the others message.
- **Teams inside a division** (`arc-new-team`): a group of workers under one lead, by default the division's manager, with a `<team name>-team.md` directive pinned to each member saying who is in it, whom they report to and who else is on what. A team that outgrows a shared manager gets one of its own, which starts its workers into the division's id and founds none.
- **Cloning** (`arc-clone-division`): a division is copied in one step, its shape and never its work, each position filled by the same agent, with no link back; each division's manager copies its own level. A core Team is used the same way, as a template.
- **Memory spaces** (`arc-setup`, `arc-new-team`, `arc-hand-down`, `arc-common`): setup chooses or creates the arc's memory space with the operator, connected to the arc's project with `manage` (`memory_system_create` with `connection_scope: "project"`), and each division gets its own when it is made. Each directive names the spaces its agent saves to (`save_memory({ target_slug })`) and searches (`context_search` covers every space connected to the project; `sources: ["fold:<project>"]` narrows to one). `memory_system_create` and `memory_system_list` are the main agent's tools, so a manager on another agent asks the main chat. The session pin that will carry the spaces is not built ([the task](https://github.com/example-org/private-repo/blob/main/1p/tasks/session-memory-spaces-pin.md)).
- **An agent for each role** (`arc-setup`, `arc-new-team`, `arc-hand-down`): the staffing note names an agent for each distinct role, reused only for the same role, so that an agent's own memory holds one role's lessons.
- **Closing** is a status in `ARC.md` and moves nothing; a stop is never a reason to close (`arc-close-team`).

## Related

- [Teams](teams.md)
- [Locks](locks.md)
- [Machines](machines.md)
- [Jobs and orchestration](jobs.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Tools and tool policy](../runtime/tools.md)
- [Skills mechanism](../runtime/skills.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
