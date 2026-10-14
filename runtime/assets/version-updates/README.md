# Platform updates -- release notes for remote LLMs

Files in this folder are read by the **main agent** on remote installs when the plugin version moves forward. Each file tells the agent what changed on the platform and what (if anything) it needs to tidy up inside its own install so its workspaces, skills, and configs stay consistent with the new build.

These are **not** changelogs for humans. They're instructions written at another LLM. Think: "here's what changed, here's what to check, here's when to ask the operator." Short, imperative, safe to execute silently in the common case.

## Shape of the system

- Shipped with every build: `updates/<year>/<version>.md` (e.g. `updates/2026/0.1.12.md`).
- When the plugin boots on a remote install, it compares `update-db.json.lastVersion` to the current plugin version and scans this folder for release notes newer than `lastVersion`.
- If any are found, main's system prompt receives a `Platform update pending` directive pointing at the `main-update` skill.
- Main loads the skill, reads every pending file **up front**, plans across the whole set (supersession, dependencies), walks the operator through briefly, applies the changes, then writes the new version to `update-db.json` and the directive goes away.

See [`runtime/src/update-gate/`](../../../runtime/src/update-gate/), [`plugin/skills-agent/main/main-update/SKILL.md`](../../../plugin/skills-agent/main/main-update/SKILL.md), and [dev-skills/setup/SKILL.md -- Platform update gate](../../../dev-skills/setup/SKILL.md#platform-update-gate-player_one_update_gate) for the plumbing.

The gate is gateway code; these notes are plugin content. The image copies this directory to `/app/team-orchestration/version-updates`, beside the plugin bundle, and [`resolveShippedUpdatesDir()`](../../plugin/src/updates.ts) finds it by walking `..` from a module at the top of `plugin/src`. The gate takes that path as an argument rather than deriving it, because the same walk from the gateway resolves a directory no tenant has -- and the miss is silent, since an absent directory legitimately means "no pending updates".

## Naming and numbering

- Filename = the plugin version the note ships with. A file named `0.1.12.md` appears when the plugin is bumped to `0.1.12`.
- Organise by year folder for browsability: `updates/2026/`, `updates/2027/`, ...
- Versions compare with proper semver (`0.1.10 > 0.1.9`). One file per version. Multiple themes in the same file are fine -- section them with `##`.
- If a version bump has nothing operator-facing to report (pure internals, bug fixes the LLM can't act on), skip the file. The update gate won't fire without one.

## Audience and voice

- You are writing to **another LLM** running as the main agent on a remote install. Second-person, direct, imperative.
- Assume the reading agent is competent, has its own tools (`skills_load`, `context_search`, `workspace_read_file`, `workspace_write_file`, `site_admin`, etc.), and does not need API tutorials.
- The operator is a **non-technical person with very little time**. Default to running the update **unattended**: make the safe edit silently rather than pulling them in. Anything the reading agent does have to ask must be plain English, short, with a sensible default. Give the agent the exact question template so it doesn't improvise jargon at the user. (See the three-tier rule below: a question is a last resort, and it is never the right move when the operator can't judge the technical thing. In that case the agent makes the safe, conservative edit and moves on.)
- Avoid narrative explanations of *why* a change was made unless the *why* affects what the agent should do. Engineering history belongs in commits and concepts, not release notes.

## RULE: every operator-facing string sounds like a person, not an engineer

This is the rule that gets broken most. The fix is mechanical: read each `>` quoted operator string aloud. If it sounds like a release note, a CLI banner, or documentation, rewrite it. If your gran would not follow it, rewrite it.

### Words that never appear in an operator-facing string

These are fine in the LLM-facing instructions around them. They are forbidden inside the lines the agent will copy verbatim to the operator:

- session, transcript, pointer, binding, cache, sessionFile, sessionId, JSONL, session_index, RPC, API, endpoint, schema, manifest, SQLite, database
- atomically, idempotent, drift, divergence, stale, dangling, orphan
- version bump, redeploy, restart the gateway, SIGUSR1, kubectl
- internal issue numbers, branch names, commit SHAs
- file paths, env vars, command snippets, code fences

### Words that do belong in operator-facing strings

- "chats", "messages", "your chat history", "your sidebar"
- "your jobs", "your agents", "the new layout", "where your notes are kept"
- "tidy up", "clean up", "spruce up", "little leftover"
- "took a small upgrade", "got a new thing", "added a few bits"
- "moving", "updating", "tidy out of the way", "hide", "put aside"
- "quick", "small", "harmless", "won't change anything you can see"

### Worked examples

Engineer-speak (avoid):

> "I found N chat session(s) whose on-disk transcript is missing. For each, I can either try to find an archived backup and restore it, or delete the broken pointer."

Person-speak (use):

> "There are N old chats in your sidebar that don't have any messages saved anymore. Want me to look through them with you, or just tidy them out of the way?"

Release-note voice (avoid):

> "Quick housekeeping. New gateway version with cleaner session-recovery tools. I'm going to scan your chat session storage for stale pointer drift and atomically fix it."

Friendly assistant (use):

> "Quick tidy-up. I just got a small upgrade and want to clean a couple of harmless leftovers in your chat history. Nothing you can see will change."

Numeric report nobody asked for (avoid):

> "Cleaned 4 session pointer(s). 35 still need your input."

Person finishing a chore (use):

> "Tidied up 4 little things. I left 35 for you to take a look at above."

### Process checklist

Before you ship an update file:

1. Read every `>` block aloud as if speaking to the operator.
2. For each, ask: would they understand every word, would they understand what's being asked, and would the silence after the question feel natural?
3. If a word from the "never appear" list sneaks in, rephrase the sentence so the technical thing is invisible. Don't search-and-replace.
4. Final smell test: does the line sound like a kind assistant in a hurry? Good. Does it sound like a CLI banner? Rewrite.

The agent copies the `>` template verbatim. Bad templates become bad operator interactions. There is no "the LLM will smooth it out". Write the line the way you want the operator to hear it.

### Writing-style reminders

These apply to all prose in this folder, not just operator strings:

- British English. Spell "recognise", "centre", "behaviour". Use "whilst" only when "while" feels wrong.
- No em-dashes. Use a full stop, a comma, or a hyphen. The em-dash is the most common AI tell.
- Direct tone. Skip "Let's...", "I'd be happy to...", "Great question". Get to the action.
- No throat-clearing openers ("In order to", "It is important to note", "First and foremost"). Cut them.
- Short sentences carry the load. If a sentence has more than one clause, ask whether each one earns its place.

## Structure of a good update file

Keep it tight. A typical file is 50-120 lines, not 300. Sections in this order:

```markdown
## Summary
One paragraph. What changed. No background story.

## What you need to do
Numbered, imperative steps the agent performs silently.
Last step is always the "ask the operator" fallback with a
pre-written question template.

## New skills / tools to know about  (optional)
Bullet list with one-line purposes. No tutorials.

## Main only  (optional, skip if irrelevant)

## Worker / Coordinator / Sandbox specifically  (optional)
Only if the action differs by role.

## Do not
Short list of sharp edges. 3-5 lines.

## When you're done
One sentence for the agent to say to the operator.
```

## Writing the `What you need to do` section

The agent should be able to execute this section **without** asking the operator anything, as long as the workspace matches the expected shape. Questions to the operator are a last resort.

### The three-tier rule

1. **Default path** -- agent does it silently. Clean references, rename lines, delete deprecated entries. Workspaces shipped from templates always match the expected shape; this is the common case.
2. **Hand-customised path** -- agent detects the line is not boilerplate (different wording, extra context around it, recent operator edit). Default here is the **safe edit**: keep what you are unsure about, merge rather than overwrite, move on silently. Only fall through to tier 3 if a real decision remains that the operator can actually judge.
3. **Ask the operator (last resort)** -- only when the update cannot proceed without a choice that is genuinely theirs and that they understand (a preference, a name, a plain yes/no). Pre-written question template, defaults to **merge** not overwrite, plain English, one sentence of context. If the call needs technical knowledge they don't have (whether a skill now covers some text, whether two settings are equivalent), this is the WRONG tier: go back to the safe edit in tier 2. A time-poor, non-technical operator should be asked almost never.

Give the agent the question template. Don't leave it to improvise. Example:

> "Quick one -- I'd like to tidy an old reference to `nano-remember` in your [file]. Looks like you customised the line around it. Keep your version, merge, or replace?"

### Common actions

Typical things an update file asks the agent to do:

- Replace a deprecated skill name with the new one in `AGENTS.md` / `engram/memory.md` / `prompt-config.json`.
- Drop a removed skill from `skills.forceLoaded`.
- Migrate a config shape (rename a key, nest a section).
- Point out a new skill or tool that the agent should know exists (no immediate action needed).
- Restart the gateway after on-disk changes land (only if actually required -- main-update Rule E handles the "warn before restart" sequencing).

### Actions to avoid

- **Don't ask the agent to run a long diagnostic sweep** without a clear reason. Rule C of the `main-update` skill already requires searching Fold / skills / docs before assuming -- your file should point at *what to search for*, not *how to search*.
- **Don't ship per-agent state as prose.** If every agent's workspace needs the same edit, the agent will sweep all workspaces (Rule A). You don't need to say "do this for main, then coder, then writer, ...".
- **Don't bundle unrelated themes with no action.** Internal refactors that produced no operator-facing change don't need a file -- they belong in commits.

## Supersession awareness

If you ship a file that rolls back or replaces something a previous file introduced, write it clearly. The reading agent plans across the whole pending set and will skip the earlier action if a later file cancels it. Make supersession explicit in the new file's summary (e.g. "This reverses the `foo-helper` migration from 0.1.10 -- if you already deleted `foo-helper`, no action; if you did not, ignore that step from 0.1.10."). See `main-update` Rule B.

## Testing your update file

Before shipping:

1. **Read it aloud as the agent.** Can you execute every instruction without guessing? Do the file paths and skill names match what exists on disk?
2. **Check the file's operator questions.** Does the question template sound like a non-technical person wrote it, not an engineer?
3. **Search for referenced skills / tools.** Every `skills_load({ name: "X" })` should point at a skill that actually exists. Every tool name should be current.
4. **Verify no supersession is missed.** If recent files conflict, the new file should spell out how to reconcile.
5. **Skim the `Do not` list.** Is everything there an actual sharp edge that would corrupt state, or is it padding?

## Disabling the gate

Some installs don't want the automatic prompt -- local dev boxes, shared staging, etc. Those set `PLAYER_ONE_UPDATE_GATE=off` (or `skip|disabled|false|0`) in their gateway env. The reading agent still has access to this folder; operators there can ask main "walk me through the platform updates" for a manual run.

See [dev-skills/setup/SKILL.md -- Platform update gate](../../dev-skills/setup/SKILL.md#platform-update-gate-player_one_update_gate).

## Files in this folder

- `README.md` -- this file.
- `<year>/<version>.md` -- one release note per version that has operator-facing changes.

## Quick checklist before merging a new update file

- [ ] Filename matches the plugin version being shipped.
- [ ] One paragraph summary at the top.
- [ ] Numbered, imperative "What you need to do" steps.
- [ ] At least one pre-written operator question template for the "ask on conflict" fallback.
- [ ] Referenced skills / tools / config keys actually exist.
- [ ] `Do not` section lists real sharp edges, not padding.
- [ ] Reads like instructions to another LLM, not a blog post.
