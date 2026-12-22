# The unattended-promise guard checks a report of a start against the session tree, and `write`/`edit` say where the file went (2026-11-11)

Two faults from the second check of Arc on the dev host (test chat `arc-smoke-4`). Task: an internal plan. Earlier fix of the same guard: commit `4fd12236a8` (the agent's own teammate send row no longer ends the turn).

## The guard misfire

**What happened.** A main chat started its manager with `teammate` (accepted) and said so; the guard left that reply alone. 44 seconds later the manager's report arrived, the main chat closed its records (a cancelled timer, an `exec`, `tools_load`, `workspace_list`, `journal`, a status line, an `edit`; no start) and wrote its final report to the operator. The guard replaced the first sentence of the report's second bullet with "I have not started a background task or worker, so this work will stop after this response. …". Nothing was running and the report promised nothing.

**Why.** The manager's report is an incoming team-chat row, which correctly ends the turn and clears the turn's acceptance. The struck sentence then matched the claim pattern's start branch: a first-person "started", "created", "set up", "launched" or "kicked off" with "task", "job", "worker", "process" or "run" anywhere in the sentence. In arc speech that is any sentence such as "I started one manager, and it ran one worker". It is a report of a start in an earlier turn, and it was true: the manager's session was on record below the main chat. The original sentence is lost (the guard rewrites before the row is written, and no log keeps reply text), so the trigger is the only reading that fits, not a recovered quote. Sentences that do not fire: "The worker has finished and reported", "The manager is still open but has nothing to do".

**Yesterday's control test pinned this misfire.** `4fd12236a8` added "an incoming teammate message after the send still ends the turn", which expected the true sentence "I've started a worker on the guide, …" to be corrected one turn after the accepted start. The control now uses a promise for that, and the report of the start is expected to stand.

**The rule now** (`runtime/src/gateway/player-one-registrations/unattended-promise-guard.ts`):

- A sentence is a **promise** when it says work carries on past the turn: future work with an unattended cue or a horizon, an automatic continuation, or a start claim that itself carries an unattended cue or a horizon ("I've launched a background worker, so you can walk away now"). A promise needs an accepted `job_create` or `teammate` start or send in this turn, as before.
- A sentence that only says a start happened is a **start report**. It is corrected only when the runtime holds no session below the speaker (`hasSessionBelow` in `runtime/src/sessions/session-subtree.ts`, the chat catalogue's lead links, passed in by `install.ts`), or when this turn asked for a start (`job_create`, `teammate` start) and was refused. The tree is read at most once a message, and only when such a sentence is present.
- When the tree cannot be read, the sentence is left as written and one warn line is logged. The guard does not write "I have not started a background task or worker" over a sentence it cannot check.

**What this gives up.** In a session that has ever started a helper, a later bare "I've started a worker on it" with no call behind it is no longer corrected. State cannot tell that lie from a true report about the earlier helper, and the false correction is the worse error: it is the runtime's own false statement, written into the agent's history. The same lie with "background", "walk away", "while you're away", "overnight" and the like is still corrected, and so is every such sentence in a session that has started nobody.

**Still open.**

- A session with nothing below it still gets the correction for setup sentences such as "I've created task T-9c33" or "I've set up arc-run-2/ …" (the word "run" inside a label). That is the claim pattern's noise, the half the operator ruled a stopgap on 2026-09-16 (an internal note).
- A job coordinator after `task_spawn_worker`: the worker's session hangs below the coordinator in the catalogue, so a start report there should now stand. Not replayed in a test.
- The replacement the ruling asks for is not built: no sentence matching, an end-of-turn check on what the turn left running and what will wake the session (the durable wake ledger in `runtime/src/agents/durable-wake-ledger.ts` has landed since), and one system entry the model renders in the user's language.

**Why the guard takes the reader as a parameter.** The guard's import graph is eight modules and its tests are light. `session-subtree.ts` reaches about 9,000 modules through the chat catalogue and the session-utils hub (esbuild metafile), so the guard does not import it: `install.ts` passes `hasSessionBelow`, and both source pins on the registration (`platform-tests/unit/hook-order.test.ts`, `prompt-hooks-registration.test.ts`) name that call.

## `write` and `edit` reported the wrong place

**What is true.** For a host run, `write`, `edit` and `read` are rooted in the run's workspace, which is the agent's own (`resolveRunWorkspaceDir`, `resolveAgentWorkspaceDir`), whatever project the session is filed in. The session header of the main chat showed the main agent's workspace and both `general` sessions showed `general`'s. So:

- a **relative** path lands in the agent's own workspace, for `main` and for any other agent;
- an **absolute** path lands where it says, the project's workspace included, unless `tools.fs.workspaceOnly` is set (then anything outside the agent's workspace is refused);
- `exec` and the `workspace_*` tools default to the project's workspace, as #615 left them.

**The fault.** `wrapToolWorkspaceWriteNotice` (`runtime/src/agents/pi-tools.read.ts`) described the tool's root, never the file's own directory. Every `write` and `edit` by absolute path into the project's workspace answered "Written to <the agent's workspace>, not the project workspace (…). To write to the project workspace, use workspace_write_file." while the file was in the project's workspace. The agent spent a turn checking.

**The fix.** The notice is built from the directory of the path the call named, resolved the way the tool resolves it. A file inside the project's workspace now gets `[workspace: <name>]`, also when the path reaches it through a link (the dev host stores the workspace under one spelling of the state directory and agents write through another). Where files are written is unchanged.

**Left alone.** `resolveWorkspaceByPath` matches `workspaces.localPath` byte for byte, so on a host whose stored paths use the other spelling the agent's own workspace is named by its path instead of "your agent workspace (main)". True, only less readable. `arc-common` still says "`write` and `edit` land in your agent's own workspace, outside the arc", which holds for a relative path only.
