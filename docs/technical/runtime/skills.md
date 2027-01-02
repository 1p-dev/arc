# Skills mechanism

This page explains how [Skills](https://docs.1p.dev/parts/skills/) works.

A skill is a folder holding a `SKILL.md` file: instructions for doing one thing well, written for an agent rather than a person. Nothing in a skill executes. The mechanism decides which skills an agent knows exist, which arrive as text in its prompt, which body wins when two folders share a name, and what accumulated corrections travel with it.

## The file

`SKILL.md` opens with YAML frontmatter and continues as ordinary Markdown. Companion files sit beside it in the same directory, and a skill body that names a relative path is resolved against that directory.

| Field | Meaning |
|---|---|
| `name` | Lower-case kebab-case, matching the folder name. |
| `description` | One line. The routing signal for search and the text shown in the hint table. |
| `tier` | `deferred` keeps the skill out of prompts. Any other value, or none, is read as `core`. |
| `tags` | Extra search terms. |
| `metadata` | A JSON5 object carrying a `player-one` block: `emoji`, `always`, `homepage`, `skillKey`, `primaryEnv`, `os`, `requires` (`bins`, `anyBins`, `env`, `config`) and `install` specs of kind `brew`, `node`, `go`, `uv` or `download`. |
| `user-invocable` | Defaults to true. |
| `disable-model-invocation` | Defaults to false. |

Front matter has to be valid YAML, and the trap is a scalar containing a colon followed by a space, most often the description, which YAML reads as a nested mapping: quote it. Player One's own settings sit under `metadata["player-one"]`. A block that does not parse is not refused; the reader falls back to a line reader that hands every value back as text, so the prose still reaches the model while `metadata` silently stops being an object and every setting in it is ignored. Ten shipped skills had been in that state (#689). `diagnoseFrontmatterBlock` now exposes the parse error, and `shipped-frontmatter.test.ts` walks every shipped `SKILL.md` through the real parser and fails on one that does not parse. Parsing lives in `runtime/src/agents/skills/frontmatter.ts`, which validates each install spec and drops a malformed one. `requires` gates eligibility: a skill whose binary, environment variable or configuration path is absent is filtered out before the prompt is built (`runtime/src/agents/skills/config.ts`).

## Where skills come from

Shipped skills are runtime assets synced at boot into the config home. Everything else is written on the installation and live-scanned.

| Source | Shipped from | Lives at | Seen by |
|---|---|---|---|
| Universal | `runtime/assets/skills/` | `<config home>/skills/` | Every agent |
| Child | `runtime/assets/skill-data/` | `<config home>/skill-data/` | Only through a parent router; excluded from search |
| Role | `runtime/assets/skills-agent/<role>/` | `<config home>/skills-<role>/` | Agents of that role: `main`, `worker`, `coordinator`, `sandbox` |
| Template pack | `runtime/assets/templates/packs/<pack>/skills/` | `<workspace>/skills/` | The one agent the forge created from that pack |
| Shared custom | not shipped | `<config home>/custom-skills/` | Every agent on the installation |
| Agent workspace | not shipped | `<workspace>/skills/` | That agent only |
| Project | not shipped | `<state dir>/projects/<id>/skills/` and `.../skill-data/` | Chats attached to that project |

The config home is `~/.1p` on a fresh install. Every path above resolves through `runtime/src/canon/paths.ts` (`resolvePlayerOneConfigHome`, `resolvePlayerOneCustomSkillsDir`, `resolvePlayerOneWorkspacesDir`): layouts differ between a bare-metal install and a container, so code calls the resolver instead of composing a path.

## Resolution order

`resolveSkillWithContext` in `runtime/src/agents/skills/resolution.ts` takes a name and returns the first match:

1. A project skill, in either library: the active project's, then each level above it, nearest first (`project-skill-scope.ts`).
2. The agent's own `<workspace>/skills/`.
3. The role directory for that agent.
4. The shared custom-skills directory.
5. The global synced directory.
6. The child directory.

A workspace copy therefore shadows a custom one, which shadows a shipped one. Sandboxed agents and the passthrough agent stop after step 2, so the platform catalogue never reaches a jailed prompt. The project is read live from the session on every call, so moving a chat between projects takes effect on its next tool call.

## Build, sync and the catalogue

`runtime/scripts/build-skills-index.mjs` walks the three shipped trees at build time and writes `runtime/assets/skills-index.json`: metadata for every bundled skill, an md5 of each `SKILL.md` and the retired-name lists. At boot `runtime/src/agents/skills/sync.ts` reads that file rather than the tree, prunes stale synced folders, copies changed skills by md5 and builds the in-memory search index.

Pruning is asymmetric on purpose. The role and child directories hold nothing but shipped content, so anything missing from the index is deleted. The global directory also holds operator-authored skills, so only retired names are removed, and the custom-skills and workspace directories are never pruned. Renaming a shipped skill therefore means moving the folder, changing the `name` and retiring the old name; skip the last step and deployed installations keep the stale copy, which then shadows the new one.

`runtime/src/agents/skills/catalog/` keeps one process-wide catalogue of every source root, warm-booted from a snapshot and swept for drift every five minutes. It backs workspace-body lookups and the metadata for skills the search index omits.

## How a skill's text reaches the prompt

The runtime does not hand the model a list of files and ask it to read one. Skills resolve into three tiers, per agent and per turn, in `runtime/src/agents/skills/visibility.ts`:

- **Force-loaded.** The body, frontmatter stripped, concatenated as plain prompt text with no per-skill heading, so the model reads it as ordinary system material.
- **Hinted.** Name and description rows in an `## Available Skills` table, so the agent knows the skill exists.
- **Discoverable.** Not in the prompt at all. Found only by search.

Force-loads come from the agent's `prompt-config.json` (`skills.forceLoaded`, falling back to role defaults, or for an agent of an exact profile such as `coding` to the profile's own list with no shared baseline merged back), the active project's list, per-session pins and live modes. A live voice call force-loads the voice channel skill for as long as the call lasts, re-derived each turn from the call registry rather than persisted; forge sessions, flow-editor sessions and the session's channel add theirs the same way. Names beginning `nano-` come first, and the rendered text is then split into shared, role and agent sections so the stable part of the prompt stays cacheable.

A skill in the session's `loadedSkills` (a pin, a `persistent` load, a start's skills) is rebuilt into the prompt every turn, which is how it survives a compaction, but only while the chat does not already hold its text. The hydration record (`SessionEntry.hydrated`, `runtime/src/search/hydrate/record.ts`), written by every load, search and tool guide and emptied when a compaction lands, says which skills the window holds in full, and the prompt leaves those out (`agents/skills/prompt-carried.ts`). After a compaction the record is empty and the skill is carried again. The check is digest-aware, so a skill edited since the chat took it is carried with its new text. The rule is the operator's of 2026-11-11: a pin never sends a skill again that the chat already holds.

Because this injection owns the catalogue, skills-sync writes `skills.limits.maxSkillsInPrompt: 0` into the configuration, suppressing the harness's own `<available_skills>` block. A skill that is neither force-loaded nor hinted costs nothing until an agent searches for it.

skills-sync also writes `skills.entries.<name>.enabled: false` for each deferred skill the configuration has no entry for yet. It writes no entry for a core skill, because a missing entry already means enabled, and it never changes an entry that exists: that entry is the operator's, set through `skills.update` or the configuration, and the sync runs at every boot.

## The tools

| Tool | What it does |
|---|---|
| `skills_search` | Snowball-stemmed word overlap on name, description and tags. `limit` defaults to 5, capped at 20. A name match scores far above a description match; workspace, project and already-hinted skills get a small multiplier for near ties. |
| `skills_load` | Loads by exact name: `skill` for one, `skills` for several. `preview: true` returns frontmatter and about ten body lines. `persistent: true` pins the skill into the session so it is rebuilt into the prompt and survives compaction. A skill the chat already holds in full is skipped and not sent again, `persistent` or not, and so is one the run's prompt already carries as a pin, judged from the session row as the run began (`agents/skills/tools/load-held.ts`). A chat on a coding harness is never sent Arc's prompt, so there a load always gives the text, the agent's always-on skills included, except five written for Arc's own prompt, which it names with that reason and the searches leave out (`agents/skills/harness-chat.ts`). A miss returns fuzzy suggestions. |
| `skills_refresh` | Rebuilds the search index without a restart, after a skill is installed or edited. |

Agents load with `skills_load` rather than the file-reading tool, and the tool descriptions say so. Reading a path directly misses hidden `skill-data` children, absent from the search index, and the skill's notes, which `skills_load` attaches. The result carries a source line and says how a change to this skill may be saved, which depends on where the body resolved from and which write tool the agent's policy allows. Output is budgeted at roughly 92,000 characters, and a multi-skill load omits whole skills by name rather than letting the result be cut mid-body.

## Skill notes

`NOTES.md` beside a skill holds the corrections agents accumulate while using it. Notes are keyed by skill name and decoupled from where the body resolves, because the deploy-managed directories are overwritten and pruned. There are three homes: the agent's own workspace, the shared custom-skills folder, and a project overlay, a notes-only directory for project-scoped lessons about a skill whose body lives elsewhere. A skill owned by a project is the exception, using the `NOTES.md` in its own bundle and nothing else.

On load, notes attach general to specific: shared, then the agent's own, then the project overlay, so the most specific text reads last. Sandboxed agents receive only their own workspace notes.

Notes are written by `save_memory`, never from the operator UI. `save_memory({ skill, lesson })` appends one dated bullet at the top of the file, with `scope` selecting `shared` (the default), `agent` or `project`; passing `notes` instead replaces the whole file, the cleanup path. Three rules bound it: a near-identical lesson is skipped, compared by token overlap rather than exact text; the file is capped at 4,096 bytes, and a write that would exceed it fails with the current contents returned so the agent can distil them; and a load truncates an oversized file to a UTF-8-safe prefix and says what was omitted. Sandboxed agents cannot write notes and use `suggestion_record` instead.

A skill can switch those prompts off for the session that loads it. `TOOL_FAILURE_INLINE_HINT` is prefixed to every non-exploratory failed tool result and `TOOL_SUCCESS_AFTER_FAILURE_HINT` to the first success after a failure, which is exactly the moment an agent has worked something out and is therefore the moment it writes a note. A prose instruction not to keep notes reads once at the start of a session and loses to a prompt that arrives at that moment, which is what a shakedown run demonstrated when six sessions held the line and one did not. `metadata.player-one.memoryPrompts: false` in a skill's front matter sets a session-scoped flag when `skills_load` loads it, honoured by the injection point and by `buildFailuresWarning`. The loop-break stop is deliberately untouched, having nothing to do with memory. Two shipped skills declare it, `no-notes` and `shakedown`, both of which already carried the prohibition in words. The flag is per session and the prompts stay on by default, and the failure ledger records either way.

## The Skills page

Admin > Skills (`/admin/skills`) is the catalogue. It reads `skills.status`, which returns one agent's eligible skills, optionally folding in a project's library, with each skill's missing requirements. Rows are grouped as Built-in, Added here and One agent's own, which map to the bundled, managed and workspace sources underneath. Opening a skill previews its files through `skills.files`, and the preview's Notes section reads `skills.notes`, a read-only method that asks the same two questions a load asks, in the same order, so a reader sees what an agent would read. Nothing on the page edits or deletes a note.

`skills.install` installs a missing dependency, `skills.update` enables or disables an entry, and `skills.search` and `skills.refresh` back search and the index rebuild. There is no per-skill enable control on the page: skills are created, imported and edited through the assistant, or on Settings > Agents and data > Project > Resources > Skills (`/project/manage/skills`) for a project's own library.

## Why a skill did not load

Working down the chain: the name must match the folder exactly; a higher-precedence copy may shadow the one that was edited; `requires` may have filtered it out; a `deferred` skill is invisible until searched, and search covers only indexed sources, never children; a stale synced folder survives a rename until the old name is retired; and after any change the index needs `skills_refresh`.

## Related

- [Prompt assembly and instruction scopes](prompt-assembly.md)
- [Tools and tool policy](tools.md)
- [Configuration](configuration.md)
- [Agents and Forge](../subsystems/agents.md)
- [Projects](../subsystems/projects.md)
- [Sandboxed agents](../subsystems/sandbox.md)
- [Memory overview](../memory/README.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- Customer page: [Skills](https://docs.1p.dev/parts/skills/)
