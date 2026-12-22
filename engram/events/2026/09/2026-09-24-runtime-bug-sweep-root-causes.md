> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Runtime Bug sweep: root causes worth finding again (#769, #768, #765, #764, #762, #754)

Lane `{bugsrt}` of the 2026-09-20 A2A round, branch `lane/bugs-runtime-0924`, 2026-09-24. Nine runtime Bug issues triaged; the operator review is in the round's `bugs-review-runtime.md`. What follows is the part a later search should find without re-deriving it.

## Node reports a missing cwd as a missing program (#765)

`spawn("/bin/bash", args, { cwd: "/does/not/exist" })` fails with `spawn /bin/bash ENOENT` (`err.path` is the program), although bash is installed. Any "spawn <shell> ENOENT" report from a tenant whose image has that shell is first a working-directory question. `cli_mirror` (`runtime/src/agents/tools/cli-mirror.ts`) spawned into its resolved cwd unchecked; it now refuses with the folder named (`4d5ff49bc`). It resolves cwd against the AGENT's own workspace (`ctx.workspaceDir`), not the chat's project workspace, so a relative folder that exists in a project workspace is missing for it. The exec tool does not show this error because `resolveWorkdir` silently falls back with a warning.

## Engram could not create its own deposit route (#768)

The base prompt deposits large inbox sources under `memory/library/inbox/NNNN/`. The Memory Space baseline scaffold creates `memory/inbox` and `memory/library` only, `workspace_create_directory` needs the parent to exist, and `isProtectedDirectoryRoot` in `runtime/src/engram/mutation-policy.ts` listed `library/inbox` for creation as well as deletion. So the first large deposit in any Space was refused (`engram_mutation_outside_sleep_policy:memory/library/inbox`), the run finished blocked, and a non-permanent fault takes the coordinator's GLOBAL cooldown (only `memory_space` + `permanent` is isolated; #710's per-Space cooldown covers only an unverified completion). `ee3c2f085` lets Engram create the route; it still cannot delete it. Whether transient/unknown `memory_space` faults should park only their Space is an open operator decision.

## The fallback card names Groq from the voice key (#764)

`resolveAvailableProvidersOutsideChain` (`runtime/src/agents/model-fallback.ts`) lists every eligible auth profile whose provider is not in the chain, for the "X is connected but not in this agent's model chain" hint. An instance with the platform's `GROQ_API_KEY` gets it reconciled at boot into the auth profile `groq:player-one-infrastructure` (`runtime/src/vault/managed-infrastructure-credentials.ts`), which serves voice transcription, not chat. So the hint names Groq where there is no Groq account and no Groq chat model. Not fixed in this lane (model-fallback belonged to another round); the fix is to name only providers with a servable chat model.

## A write outside every Memory Space root reads as a project gate (#762)

A Workspace that holds Memory Spaces is never reachable as a whole (`projectWorkspaceOwnershipById` marks it non-standalone, and the link store refuses a project link for it). A file in it is reached only through `memoryAccessForPath` in `requireWorkspaceFileAccess` (`runtime/src/workspaces/access.ts`), i.e. only when the target lies inside a registered Space root. A write that misses the root (typically one that dropped the `basePath` save_memory returns) fell through to the generic Workspace check and was refused "linked to no project", for main as much as for any member. The ticket read it as a non-main gate and tried to link the container. With the ticket's exact configuration rebuilt in a test, main and a member both write inside the Space. `110e31000` makes that refusal `workspace_holds_memory_spaces`, naming the save_memory route.

## A title can become "user" without the user typing (#754)

Server-side title writers use `auto`, `derived` or `system`; only the `sessions.title.set` RPC writes `user`, and it defaults to `user` when no source is given. Both UI rename boxes commit the box's content even when unchanged: `useInlineRename` commits on blur, and the chat header rename pre-fills the current title. Opening rename and clicking away saves the displayed title (possibly generated, possibly stale from another tab) as user-authored, and a `user` write always wins over any title. Not proven on the reporting tenant: nothing logs title changes. Options (UI no-op on unchanged, protocol compare-and-set, a log line per `user` write) are with the operator.

## "request needs a valid policy" is pre-0.3.235 (#769)

That `oc_vault` sentence was removed by #731 (`2da0fc732`, v0.3.235); a malformed policy now names the missing member. A report quoting it is from an older build. Verified live on dev-host: a GET, proxy, bearer policy for a `flow:<workspaceId>:<flowName>` principal mints. Cleaning up a Vault probe item on dev-host: `oc_vault_manage` is refused on `/tools/invoke` (`vault_boundary`); the operator route is `POST /__jobs__/vault/admin` on loopback with the gateway token and the `oc_vault_manage` body (`{action: "delete", ref, confirm: "delete:<id>", revokeBindings: true}`).

## Current retrieval

- [memory systems](../../../concepts/projects/memory-systems.md)
- an internal note
- an internal note
- [hung llm run watchdog](../../../concepts/problems/hung-llm-run-watchdog.md)
