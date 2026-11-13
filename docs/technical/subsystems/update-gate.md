# Update gate and release notes

This page explains how [Your installation](https://docs.1p.dev/parts/your-installation/) is brought up to date.

Two separate things get called an update. The **platform upgrade** moves an installation onto a new build, from the customer's own account outside the installation, and is the trigger for everything below rather than part of it. The **update gate** runs inside the installation once that build is up: it compares the running version against the last version walked through here, and when release notes shipped in between it puts the main assistant through a walkthrough that explains the release in plain language and repairs what the new version needs.

A silent channel runs beside it for changes the operator should not have to know about, injected once per agent by `runtime/src/update-gate/agent-updates.ts`.

## When an update is pending

Pending requires both; one without the other is not an update.

| Condition | Source |
|---|---|
| The recorded version is behind the running version (semver) | `lastVersion` in `update-db.json` against the running build |
| A shipped release note has a version above `lastVersion` and not above the running version | `listPendingUpdateVersions` in `runtime/src/update-gate/shipped-notes.ts` |

The second condition stops a bare version bump firing a blocking screen over nothing. Three call sites evaluate it: `checkUpdateGate` at boot, `readUpdateStatus` behind `update.status`, and `buildMainUpdateDirective` on every turn. The boot check is authoritative and self-heals, rewriting the file at the running version when nothing matches.

The running version is `getPlayerOneBuildInfo().version`, published at boot and served to the UI by `platform.versions`, behind the component versions on Admin > Runtime (`/admin/gateway`).

The only durable state is `update-db.json`, written through one path resolver in `runtime/src/update-gate/db.ts`. It holds `lastVersion`, `updatedAt`, an optional `clearedReason` and `clearedOutcome`, the walkthrough lock and this release's walkthrough session. No marker files exist, so nothing goes stale. Release notes are content rather than state: they ship as `<package root>/assets/version-updates/<year>/<version>.md` and are passed into the gate as an argument rather than derived inside it, because an absent directory legitimately means "no notes" and a wrong answer would auto-clear every release silently.

## The per-turn directive

`buildMainUpdateDirective` returns a block that `runtime/src/agents/prompt/builder-hook.ts` prepends to the main assistant's system prompt, fresh on every turn of the default agent and only for that agent, until the recorded version moves. The text is stable between writes, so prompt caching still hits.

It names both resolved paths for this installation, lists the pending versions inline, and tells the assistant to load the `main-update` skill. A failure reading the state yields an empty directive, because a gate hiccup must never fail a prompt build. A second variant replaces it when another conversation holds a fresh claim, telling that assistant to stand down.

## The banner and the walkthrough chat

`ui/src/components/setup/UpdateGate.tsx` mounts after onboarding's gate and polls `update.status` every 4000 ms. When the answer is pending it takes the whole viewport: a red **Required update** banner with the version pair, **Manage providers** and **Skip update**, over a full-page chat with the main assistant that auto-sends the walkthrough request, so the update starts immediately rather than on the next visit.

That chat is one specific conversation. `readUpdateStatus` mints `agent:main:aa:<uuid>` once per release through `ensureWalkthroughSessionKey` and persists it beside the lock. The UI seeds its session key from that value and auto-sends only into an empty session, so a reload resumes the operator's own thread, and every terminal write rebuilds the entry without the session, so each release gets its own chat.

It is assigned to Default Project before mounting, through `assignInitialSessionProject`, never inheriting the selected project, and preparation fails closed.

## The lock

Two tabs must not run two walkthroughs. The lock lives in the state file as `inProgress`, with `UPDATE_LOCK_STALE_MS` at fifteen minutes and heartbeats throttled to one a minute.

It carries the platform version it claimed, which is the point. Without it a conversation that claimed the previous release looked like the owner of every later one, and ordinary chatter kept it alive, so a new release showed "Update in progress" with nothing running. Status reads and heartbeats honour only a fresh same-version claim, and `beginUpdateWalkthrough` replaces an older one as `tookOver: "superseded"`. Every failure degrades open, so the worst case is a duplicated run rather than a blocked update.

## Inside the walkthrough

The `main-update` skill at `runtime/assets/skills-agent/main/main-update/SKILL.md` is loaded on demand, never force-loaded. Four invocation modes share one flow and differ only in the filter: the automatic directive, a manual check on a disabled host, an explicit version range, and resuming a skipped update from main's `AGENTS.md`. Two rules shape the rest.

**Read first.** Reading state and notes, listing agents, searching, loading skills and running any dry-run are read-only, and happen before the operator is spoken to. The skill forbids claiming that permission is needed to inspect update information.

**Ask only before destructive work.** A question is reserved for anything that could delete, overwrite, replace or irreversibly migrate the operator's own work, with merging as the default. The one exception is the model preflight, non-destructive but a change of preference: it checks the model serving the turn against the configured chain and its capability grade, then asks before switching.

Credential repair is read-only first as well: a credential can live in the vault, a provider auth profile, configuration or the process environment, so absence from the config file is not evidence one is missing, and no value is printed or written to the report. Memory Space repair separates binding health from recall health, because a registered space can hold notes with far fewer vectors while binding repair reports "attached". The full rebuild goes through `memory_system_rebuild_fold`, which resolves only the immutable `fold_project_id` and needs `confirm_full_rebuild: true` after the operator approves the token cost.

## Outcomes

Site availability is never conditional on repair success: the gate records what happened and always releases.

| Outcome | Meaning |
|---|---|
| `complete` | Every required action was applied and verified |
| `partial` | Work remains because a repair failed or a service stayed unavailable |
| `operator-deferred` | The operator asked to use the site before the run finished |

All three advance the non-decreasing `lastVersion` marker and drop the lock, because `clearUpdateGate` rebuilds the entry without `inProgress` or the walkthrough session. The assistant records the result through `site_admin` with `action: "clear_update"`, the same function `update.clear` calls.

Unfinished work stays durable outside the gate, written before it is released: a timestamped report under `<main workspace>/fold/update-reports/`, which Fold indexes so later sessions can search it, and a `## Platform update follow-up` section of checkbox items in main's `AGENTS.md`.

The directive then stops on the next turn, but the screen does not vanish underneath the operator: the UI holds a completion screen until Continue is pressed.

## Ways out

**Skip update** opens a confirmation headed **Skip this update?**, warning that skipping may leave Player One partly updated, then calls `update.skip`. The ordering is the design: `skipUpdateGate` derives both versions server side, prepends `Update from X -> Y was skipped and must be resumed as soon as possible.` to main's `AGENTS.md`, and only then records `operator-deferred` and advances the marker. A failed reminder write leaves the gate open and surfaces the error; the method is idempotent on retry.

Asking the assistant to skip in chat reaches the same place through `site_admin`, and `update.clear` remains a last-ditch exit. `PLAYER_ONE_UPDATE_GATE` set to `off`, `skip`, `disabled`, `false` or `0` disables the directive and the status read for a whole installation; a typo leaves the gate on, because failing towards a visible update is the safe direction. The skill still works there, so an operator on a disabled host can ask for the updates to be run by hand.

## Writing a version-update file

A release note is one Markdown file named for the version it ships with, under a year folder: `runtime/assets/version-updates/2026/0.3.145.md`. Several themes in one file are fine, sectioned with `##`. A version with nothing operator-facing gets no file, and the gate will not fire. `runtime/assets/version-updates/README.md` holds the full format.

Sections run in order: `## Summary` in one paragraph, `## What you need to do` as numbered imperative steps, optional sections for new skills or a single role, `## Do not` listing three to five real sharp edges, and `## When you're done` in one sentence.

The file addresses another model running as the main assistant, so it is second person and imperative. Any line quoted for the operator to hear addresses a person with no technical background and no time: session, cache, schema, restart, file paths and command snippets are banned inside those lines, the default is the safe edit made silently, and asking is the last resort. Supersession is stated in the summary, because the assistant plans across the whole set and skips an action a later file cancels.

A note that asks the agent to change the operator's own files is instructions, not code: the agent does the work with its own tools, and no helper script ships beside the note. A shipped parser turns each case into a rule to get right and each case it misses into a silent "nothing found", where the agent reading the files can tell a roster from the operator's notes. The safety is in the steps: look first and change nothing, ask once, act only on a clear yes, copy every file before changing it, keep the operator's own words, and report. Point the note at the skill that already says how to do the work rather than restating it. The 4.0.25 note, which brings old team pages onto the Teams page through `team-manage`, is the example ([Teams](teams.md#teams-from-before)).

A note may also carry what changed for the assistant to hold and answer from, apart from what it must do: the 4.0.25 note has a "What else changed" section on compaction, the starting effort, the project lists and the chat controls, which the assistant is told to leave unsaid unless the operator asks. A workspace file seeded once is not refreshed by an upgrade, so a change to a seeded file that existing workspaces must follow is a step in the note: 4.0.25 has the assistant correct its own `AUDIO.md`, which told it to put a Groq key in the gateway's environment. Where a release changes what a provider connection serves, the note points at the skill that walks the operator through it (`providers-readd`) and leaves the walkthrough to that skill.

## Related

- [Prompt assembly and instruction scopes](../runtime/prompt-assembly.md)
- [Skills mechanism](../runtime/skills.md)
- [Configuration](../runtime/configuration.md)
- [Projects](projects.md)
- [Models, providers and routing](models.md)
- [Memory overview](../memory/README.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- [Environment variables](../reference/environment.md)
- [Your installation](https://docs.1p.dev/parts/your-installation/)
