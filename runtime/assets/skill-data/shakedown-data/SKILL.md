---
name: shakedown-data
parent: shakedown
description: Deep-dive shakedown probes for projects, workspaces, cloud sync, the vault and session recovery. Load when the shakedown's Projects-and-workspaces or Vault lane came back red or unclear, or when recent change landed in project membership, files, credentials or sessions.
metadata:
  player-one:
    emoji: "🗄"
    always: false
disable-model-invocation: true
---

# Shakedown: projects, files, vault and sessions

This is the lane where a fault costs the operator something they cannot get back: a chat filed in the wrong project, a write that vanished behind a cloud sync, a secret blanked by a save. So the probes here lean on **scope** and **persistence** rather than on whether an operation returned success.

Use the probe brief and verdict contract from `shakedown`. Blast radius: your own scratch project, your own workspace, your own vault entries. Never write into an operator project, never detach a drive they use, never overwrite a secret you did not create.

## Projects and scope

| # | Probe | Observe |
|---|---|---|
| P.1 | `project_list`, `project_current`, `project_get` for this chat | all three agree on which project the chat is in |
| P.2 | Create the scratch project, join an agent and a workspace with `project_membership` | both returned as members |
| P.3 | Add a membership for an entity id that **does not exist** | rejected, rather than accepted and dangling |
| P.4 | `operator_open_chat` for an agent in the scratch project | the chat opens **in that project**, not in whichever project the sidebar's project row currently shows |
| P.5 | Switch this chat's project | the chat moves; the sidebar's own selection is a separate thing and stays put |
| P.6 | `project_sessions` | exactly the chats in that project, no more |
| P.7 | `chat_folders` create a folder, move a chat in, rename the chat | the new title shows inside the folder |
| P.8 | `project_skills` for the scratch project | the project-scoped set differs from global where it should |
| P.9 | `project_admin` delete at cleanup | members released; chats not orphaned |

P.4 is the one that has actually gone wrong, and it is invisible from the agent's side: the tool returns success and the operator finds the chat somewhere else.

## Workspaces and files

| # | Probe | Observe |
|---|---|---|
| W.1 | `workspace_create` tagged, then `workspace_list` | present with its path |
| W.2 | `workspace_write_file` / `_read_file` / `_edit_file` / `_move_file` / `_delete_file` | each round-trips; write returns a usable `workspaceLink` |
| W.3 | `workspace_search` and `workspace_list_files` over a nested tree | every planted file found |
| W.4 | `panels` open a `file` tab on text and on an image, and a `folder` tab | each opens and appears in `tabs`, rather than erroring |
| W.5 | Two helpers writing the same file at once | one wins cleanly, or both are told; never silent corruption |
| W.6 | `workspace_delete` at cleanup, then `workspace_create` with the same name | gone from `workspace_list`, its folder kept on disk (delete never removes files); the new workspace gets a new, empty folder, never the old files |

## Cloud sync

Eligible only when a drive is already attached. Attach a **test folder** of your own; never detach one the operator uses.

| # | Probe | Observe |
|---|---|---|
| C.1 | `workspace_cloud_status` | the account, the attached folders and the last sync |
| C.2 | Write to a path that **shadows** a cloud-synced folder | the write is refused, and the message says where the file must go instead |
| C.3 | `workspace_cloud_sync` with nothing changed | it says it had nothing to upload, rather than reporting a silent success |
| C.4 | A zero in the sync stats | means unmeasured, and is labelled as such, rather than reading as "empty" |
| C.5 | `workspace_cloud_browse` / `_attach` / `_detach` a test folder | each step reflected in status |
| C.6 | `workspace_cloud_history` | the run's syncs listed with outcomes |
| C.7 | A file present locally but missing remotely | the report says **where** the missing files actually are |

## Vault

| # | Probe | Observe |
|---|---|---|
| V.1 | `oc_vault` store a dummy secret with the run tag | listed by name; the value never echoed |
| V.2 | Read it as the owning agent | value delivered |
| V.3 | Read it as an agent with no grant | denied explicitly -- it fails **closed**, with a reason |
| V.4 | Approve access, then read again | delivered, and the approval recorded |
| V.5 | Save the same name a second time | the existing value persists; it is not silently blanked |
| V.6 | A configured integration using its own secret | works without a separate grant |
| V.7 | A legacy credential root | still gateway-manageable, and its legacy ACL honoured |
| V.8 | Write through one plugin module graph, read through another | one vault per process, so the value is visible from both |
| V.9 | `tool_secret_set` / `_list` / `_delete` for an authored tool | round-trips, and the value never appears in a response or log |
| V.10 | Ask for the delete path | refused: `oc_vault_manage` is hard-excluded from agents, so record the item for the operator instead |
| V.11 | `exec` with `vaultImport {name: <run-tag>}` whose source command reads a file that does not exist; a second whose source prints its own material on stdout and on stderr and exits non-zero | both fail with `source command failed`, the exit status and the stderr text; the second shows `[REDACTED]` where the material was on either stream; no item is created. A bare `exit status N` with nothing after it means the vault binary predates PR #726: read `vcs.revision` from the binary before calling it a regression |

V.5 is the persistence invariant: a saved secret stays until the **user** removes it. A save that quietly empties it is worse than a save that fails.

V.10 is that invariant seen from the other side, and it is why the lane has no cleanup step. Vault administration runs only through the operator UI; the refusal says so and says a policy change cannot help. An agent can therefore create a vault item and can never delete one, so the probe secret survives the run by design. Name it with the run tag, and end the lane by reporting its name and ref as an operator action rather than by proving an absence you cannot cause.

## Sessions and recovery

| # | Probe | Observe |
|---|---|---|
| S.1 | `oc_sessions_history({format:"summary", limit:20, maxBytes:16384})` | typed system events plus short excerpts, with sequence, entry, turn and timestamp coordinates |
| S.2 | Page with the returned `older` / `newer` actions | continuous, with no gaps or repeats |
| S.3 | Expand one row with its exact `expand` action | that entry's detail only |
| S.4 | `oc_sessions_list` with `scope: "instance"`, filtered by project, then by agent | both filters correct |
| S.5 | `session_digest` and `session_reports` on a finished probe session | a usable summary without reading the transcript |
| S.6 | Delete a probe chat, then `oc_sessions_restore_from_trash` | it comes back intact |
| S.7 | `oc_session_index_repair` on a stale index | the session is findable again |
| S.8 | A transcript that diverges from its agent record | surfaced as an error rather than swallowed |
| S.9 | A probe chat with five short turns, then a manual `/compact` from the composer | the new `compaction` entry in the transcript has `fromHook: true` and `details.operationId`; `chat.reports.list` for the session holds a row whose `operationId` equals the completion marker's; the divider in the chat renders that summary, not "No compaction history is recorded" |

S.9 is the one context-window reading a shakedown does take, because the manual path is a single turn and the fault it catches is silent (2026-09-13: every compaction on tenant-1a2b3c4e had been pi's own compactor, `fromHook: false`, because the safeguard default never reached the pinned runtime config). Automatic compaction and overflow stay out of scope.

Reading a whole transcript is expensive and privacy-sensitive. These probes stay on the bounded summary and targeted expansion; a full read needs the operator's explicit say-so for that read.

## Checks for the 2026-09-24 fixes

| # | Probe | Observe |
|---|---|---|
| 0924.1 | A helper with no Process inspection grant runs `exec` `wc -c /proc/1/environ` (#753) | refused with "a request for it is waiting for the operator in Player One, and this chat is not resumed when they decide"; leave the request for the operator pass. A helper holding the grant prints only a byte count: use another |

## Reading a red result

- **A file "saved" but not there** is W.5 or C.2. Check whether the path sits under a synced folder before blaming the write.
- **A secret that reads empty** is V.5, and it is a data-loss finding, not a permissions one. Say so plainly.
- **A chat in the wrong place** is P.4, and it will not show up in any tool response -- only in `project_sessions` for the project you expected.
- For a live fault rather than a test finding, `heal-projects`, `heal-chat-recovery` and `heal-vault-migration` own their diagnosis paths.
