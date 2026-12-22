---
created: 2026-04-20
updated: 2026-08-01
---

# Memory framework

How Agency Agent agents save and recall knowledge.

> **The April 2026 design below is superseded (banner narrowed 2026-07-24).**
> This doc began as the April 2026 multi-style design (role-named style skills
> over a workspace `memory.md` with Engram tiers); that design is retired and now
> quarantined in the Historical section at the end. Everything above it is
> current: the "Core rule" still holds and the body documents the live V2
> memory-system mechanics as of July 2026. The April mechanism was replaced by
> **registered V2 memory systems**; the role-named styles and the generated
> `memory.md` are gone (builders removed from `agent-workspace-bootstrap.ts`).
> Canonical tool-level docs: [[memory-systems]], [[save-memory]].

## Core rule (still current)

Save where the next turn's search will look. Memory is a destination problem: predict the recall cue, then choose the skill, Memory Space, flow or always-on rule that a future agent will search or receive. Ordinary Memory Space notes enter through the inbox; Engram owns their eventual internal placement.

## How it works now

The loop is `Search -> Work -> Save`, driven by `nano-loop`.

- **Recall is `context_search`**: one tool call fans across the agent's Memory Spaces, FTS5 (jobs, tasks, sessions, files), and the skill, tool and flow catalogues. Memory content is not scanned into the prompt. The owning agent receives only its primary Memory Space's short `READ.md`, which says when remembering or recalling there may help; there is no generated `memory.md` Core tier loaded each turn.
- **Save is guide-first `save_memory`**. For a registered Space, `save_memory({ target_slug })` returns `READ.md`, `WRITE.md` and a guarded Workspace target. `READ.md` confirms the fit; `WRITE.md` gives the inbox or library intake path and retrievable-note guidance. The agent writes the file itself. `save_memory({ skill, lesson })` appends to a skill's `NOTES.md`. A bare `{ lesson }` is refused. See [[save-memory]].
- **Save guidance lives in the force-loaded `nano-saving-memory` baseline and the `save_memory` tool itself.** For a loaded skill, the agent follows the resolver-aware `Saving changes:` line under `Source:` and does not duplicate a permitted direct update. An unloaded or notes-only skill correction uses `save_memory({ skill, lesson })`; every other ordinary save calls `save_memory` without another search or skill load. `agent-memory` remains an unhinted detailed reference for unusual filing questions and troubleshooting. Existing `memory_write_skill` values and retained `memory-style-*` files are compatibility-only. Current routing never auto-loads or injects them.
- **The store is a registered V2 memory system** per agent (`mem-<slug>`) with a
  Fold-indexed `memory/` zone and contract files. Core agents (main, coordinator,
  general) get one provisioned at boot. See [[memory-systems]].

## Prompt ownership: when, where, how (2026-07-21)

The runtime memory prompts had blurred three concerns: when an agent should save, where durable knowledge belongs, and how `save_memory` plus the guarded Workspace tools actually file it. `nano-loop` had accumulated filing mechanics, `agent-memory` duplicated the trigger list and documented obsolete assumptions, and sandbox guidance sat in prompts sandboxed agents never load. The cleanup gave each prompt one job. Full verbatim detail: an internal note, "runtime memory saving skill architecture cleanup".

- `plugin/skills/nano-loop/SKILL.md` owns **when** to save. Its Save section stays prominent and interrupt-driven ("stop, route, record, continue" -- not at end of turn), keeps the full trigger list, and points at `nano-saving-memory` instead of explaining memory-system mechanics. It also carries the runtime's `[system-message] Reminder to remember` handling; see [[conversation-memory-reminder]].
- `plugin/skills/nano-saving-memory/SKILL.md` owns the force-loaded **direct save route**. A save trigger continues the current work: call `save_memory` immediately, without `context_search`, skill search or a memory-skill load. The primary Space's `READ.md` is already in the prompt; `save_memory` returns the writable choices, full guide and guarded target. If the returned Workspace writer is not callable, load that exact named tool through `tools_load` without searching. The skill sits immediately after `nano-loop` in `NANO_BASELINE` (`runtime/src/agents/prompt-config/config.ts`), so main, coordinator, every named worker role and the unknown-role fallback inherit it. Persisted force-load overrides are merged with the baseline. `engram`, `passthrough` and sandbox use separate prompt contracts.
- `plugin/skills/agent-memory/SKILL.md` remains the **detailed filing reference** for unusual guide failures, destination questions and skill-note maintenance. It is no longer a default hint and no base-prompt router sends ordinary saves through it. `agent-memory` is in `RETIRED_HINTED_SKILLS`, so stale persisted hints are stripped while exact-name loading remains possible for deliberate troubleshooting.
- `plugin/skills-agent/sandbox/sandbox-remember/SKILL.md` owns the sandbox save loop. Sandboxed agents get `SANDBOX_FORCE` (`sandbox-agent-core`, `sandbox-remember`, `nano-silent-reply`, plus `SANDBOX_REQUIRED`: `nano-guard`, `nano-hosting` and `nano-todo`) and never receive `nano-loop`, `nano-saving-memory` or `agent-memory`.
- `plugin/skills/nano-delegate/SKILL.md` absorbed the rule that used to live in `nano-loop`: "Do not use `main` as the general fallback; use `General` when it is available." Target selection belongs where delegation is decided. `nano-loop`'s search section was compressed without losing its first-principles behaviour: acknowledge the operator, call `context_search` first, use a genuinely different capability angle for `query2`, load surfaced skills through the skill loader, discover missing tools with `tools_search` instead of guessing, and choose a specialist when one fits. See [[two-genuinely-different-angles]] and an internal note.

The `agent-memory` rewrite cut the file from 165 lines to 71; the 2026-07-22 and 2026-07-23 follow-ups took it to 75.

## Aggressive saving (operator decision, 2026-07-21)

The operator asked for aggressive saving. Whenever a loaded skill reveals a missing step, correction, edge case, workaround or better method that is absent from the skill body and its notes, the agent must record that future-use guidance against the skill. The incident is evidence, not the note: run history and task-specific details stay in their own records, while independently durable user or project knowledge uses a Memory Space. Learnable failures, operator corrections, durable facts, preferences, decisions and reusable techniques are captured in their correct destinations when discovered, before the result is returned -- "save first, ship second", because the workaround is the learning. Expected negative checks, user-stopped calls and a tool merely being unavailable are not lessons in themselves; if one of them leads to a durable correction, that correction is recorded.

Source authority is part of every save decision. A direct operator message can establish an operator preference. Information received from a teammate remains agent-reported knowledge, and any second-hand claim about what the operator likes or wants stays attributed to that teammate unless the operator confirms it directly.

## Store routing (the destination tree)

When a save trigger fires, route by destination. `nano-saving-memory` states it as "save where the future recall cue lives", in this order:

1. **Own `AGENTS.md`** for an always-on rule that must affect every turn ("owner is vegetarian; never suggest meat"). This is the rare exception, not a general memory store: keep the file lean and trim anything stale on every edit.
2. **The skill** for future-facing guidance about how a tool, skill or flow should work: a reusable correction, missing step, constraint, edge case, workaround or better method that could belong in its body. `skills_load` puts a `Saving changes:` line directly under `Source:`. It derives the route from the resolved project, agent-workspace, instance-custom, global, role or child source, canonical bundled-skill membership, sandbox state and the current agent's writer allowlist. Follow that line rather than inferring editability from a path. A permitted body update is the complete save; review attached notes first, fold in relevant guidance, remove only notes made stale or duplicate, and do not add a second save for the same change. A notes-only or unknown route uses `save_memory({ skill, lesson })`. Run history stays in the task or session record; independently durable user or project facts use the relevant Memory Space. If no relevant skill exists, offer to create one through `skill-learning`. See [[skill-notes-channel]].
3. **The current project's writable Memory Space** for project-specific facts, decisions and operator preferences. Preferred over the agent's own Space so the knowledge stays with the project.
4. **The agent's own primary Memory Space** for personal, cross-project or role-specific knowledge, and whenever no project Space is available. A coder keeps reusable coding context, a travel agent keeps travel context, main keeps broad operator context. Another Space only when its purpose and audience are the natural future recall location.

Also still in the tree, for cases the four-step order does not cover:

- **Pointer** when the value is "look over there".
- **Suggestion record** for sandbox agents (write-only suggestions).
- **Do not save** when the lesson is routine or already indexed well.

Avoid duplicating one fact across destinations unless each copy serves a different recall cue. Never claim to have remembered something until a file, skill note or always-on rule was actually written.

**Superseded same day (2026-07-21, commit `65113ea8d` "memory: prefer project spaces when saving").** The architecture note written earlier that day described the agent's own primary role Space as the default home for durable work knowledge, with other Spaces as the exception. Project-Space-first is the live rule; the role Space is the fallback and the home for personal and cross-project knowledge.

## The fast path and the write boundary

The primary Memory Space's `READ.md` is supplied in the agent prompt. At a save trigger the agent still calls `save_memory` directly: the tool supplies the current writable choices, `WRITE.md` intake guidance and guarded Workspace target without requiring a memory search or skill load. The agent then creates a dated inbox note with `workspace_write_file`, or updates an existing entry with `workspace_edit_file`. `READ.md` says what the Space is for and when knowledge belongs there; it is not a folder map. `WRITE.md` gives the permitted intake path and what a useful, retrievable note must contain; it is not permission to file directly into Engram's taxonomy. Direct concept or event filing is appropriate only when the writer rules clearly allow it.

The boundary is identical for every Space:

- Create ordinary durable notes only in the inbox.
- Put an intact retained source or reference file only in the library. Where a Space has no established library route, admit the source through the inbox rather than creating a library folder.
- Make a small, contained in-place correction to an existing durable memory file only when the target and the change are clear.
- Create, move or delete nothing else. Never edit `SUMMARY.md`, `RECALL.md`, `READ.md`, `WRITE.md`, `NOTES.md`, `system/` or the taxonomy. Engram owns all wider Memory Space maintenance during sleep.
- If the target or the existing file is uncertain, write an inbox note instead of guessing. Do not guess Memory Space slugs or raw paths, and never use unscoped raw file tools for Memory Space content.
- For a public Space, remove credentials, personal data, internal infrastructure, security details and unreleased information before writing.

Memory files become recallable through `context_search` once Fold indexes them. On a modern two-zone Space only the `memory/` subtree is indexed -- root contracts, `system/` and other root-level siblings are not; a legacy engram indexes its whole registered root, and the guide states which case applies. Skill notes surface on the next applicable `skills_load`. See an internal note.

## `save_memory` in this flow

Canonical tool contract: [[save-memory]]. In framework terms:

- `save_memory({})` lists the writable Spaces, labels how each one is available and puts current-project Spaces first. With exactly one writable Space it returns that Space's full guide instead, which the agent should use rather than immediately re-requesting the same slug.
- `save_memory({ target_slug })` checks write access and returns the exact guarded Workspace target (`workspaceId`, optional `basePath`, path template), `READ.md`, `WRITE.md`, audience and the Fold-indexed zone. It does not write a memory file.
- `save_memory({ skill, lesson })` is the one direct side-effect route and writes the skill note immediately. Omit `scope` normally: a resolved project-owned skill uses its project bundle, every other skill uses shared notes. The third accepted value, `scope: "agent"`, writes to `<workspace>/skills/<skill>/NOTES.md` private to the calling agent, and is the only deliberately private skill-note route. Project scope is ownership, not a chat override.
- A bare `save_memory({ lesson })` is refused; the v1 fallback that wrote `<workspace>/engram/memory.md` has been removed, so every write now lands in a registered Memory Space or a skill's `NOTES.md`.

One operational gotcha genuinely lives in `runtime/src/agents/memory/save-memory.ts`: an unchanged guide requested again in the same conversation returns a short reuse notice (`renderSingleSystemGuideForConversation`), so reuse the earlier guide or pass `refresh: true` only once it has fallen out of context.

A second rule is agent-facing prose, not something `save_memory` can produce. `agent-memory/SKILL.md` tells the agent that an `EACCES` opening a Space's `system/settings.json` means that Space's workspace storage permissions are broken, so preserve the exact error and tell the operator, because retries and alternate write routes do not repair that boundary. `save_memory` never triggers it: it does not import or call `readSettings`, and `readSettings` (`runtime/src/knowledge/memory-systems.ts`) swallows read failures and returns `DEFAULT_SETTINGS` regardless. The real source is the settings WRITE path -- `memory_system_settings_set` (`runtime/src/knowledge/memory-system-manage.ts`) reaches `writeSettings` (`runtime/src/knowledge/memory-systems.ts`), a plain `writeFileSync` that fails on a root-owned `system/settings.json`. See an internal note for the tenant filesystem-ownership incident behind that rule.

Memory contract files may evolve. Change `WRITE.md` for filing rules, `READ.md` for structure and consumer guidance, `README.md` for purpose and lifecycle, and use `memory_system_update_access` rather than editing `system/access.json` by hand. Contract-file changes get a dated `system/changelog.md` line (`updateAccessJson` in `runtime/src/knowledge/memory-systems.ts` appends one automatically, creating the file when absent). If the structural change is uncertain, capture the knowledge in the inbox and leave the decision to the owner. Administrative changes to purpose, access or sleep settings belong in the Memory Space management flow, not the save flow.

## Sandbox path

`sandbox-remember` was deliberately not renamed alongside `nano-saving-memory`. It states that `suggestion_record` is the sandbox's one-way notebook to its owner -- it does not update the agent's own knowledge or instructions -- and stresses immediate, aggressive recording of durable knowledge gaps, learnable failures, workarounds, recurring user needs and missing capabilities. It excludes routine successes, expected negative checks and one-off requests without durable value, and forbids personal data, customer identifiers, credentials, secrets, full transcripts, raw internal errors, file paths and self-instructions. A suggestion carries three fields: `topic` (short slug), `kind` (`observation` / `request` / `question`) and `observation` (one to three specific, generalised sentences).

Sandboxed agents can receive a `save_memory` guide but cannot complete a Memory Space write: their tool floor lacks the guarded Workspace write tools, and the skill-note route refuses them outright, pointing them back at `suggestion_record` or a `target_slug` they can write. Their practical write path is `suggestion_record`. See an internal note and an internal note.

## Open follow-ups (as of 2026-08-01)

- `plugin/skills-agent/sandbox/sandbox-agent-core/SKILL.md` still repeats the older write-only notebook instructions and still permits customer identifiers "unless strictly necessary to describe a pattern", while `sandbox-remember` now forbids them outright. Unreconciled; the operator wanted that duplicate block reduced in a separately reviewed change.
- Resolved since the note: it recorded that no skills-index build had run during the prompt-only cleanup. `plugin/skills-index.json` now contains `nano-saving-memory`.

## Historical: the April 2026 multi-style design

Superseded by V2 Memory Spaces; kept for context. The original design loaded one role-named style skill at save time: `memory-main` (main), `memory-worker` (craft workers), `memory-project` (coordinators) or `sandbox-remember` (sandboxed), on top of a workspace `memory.md` with Engram tiers (Core, Conscious, Subconscious, Short-term and Archive). That generated `memory.md` and those role-named styles are gone. The later `memory-style-*` catalogue is also superseded. Its files and old `memory_write_skill` values remain only for deployment compatibility: current routing never auto-loads or injects them, but exact-name loading remains available while an existing legacy Space contract or explicit operator configuration names one. The seven retained catalogue files now live under `plugin/skill-data/memory-style-*` (agent-history, coding-agent, document-archive, entity-profile, personal-notebook, support-kb, wiki); the old `plugin/skills/memory-style-*` directories survive on disk as empty, untracked leftovers.

The enduring separation is between lightweight agent guidance and Engram maintenance. `READ.md` carries the Space summary and remember/recall cues. `WRITE.md` carries permitted intake, retrievable-note, cross-reference and safety guidance. Engram maintains taxonomy through its base prompt, the actual tree and `NOTES.md`, during Sleep consolidation.

## History

- 2026-04-20: Designed and deployed the multi-style framework (role-named style
  skills + workspace `memory.md` tiers).
- 2026-05-20: Memory systems v0.2.2 -- guide-first writes, style-skill backed
  `WRITE.md`, robust Fold bindings, core-team default memory provisioning.
- 2026-06-23: Recall confirmed as `context_search`; generated `memory.md`
  builders removed as dead code; this doc reconciled to the V2 model (the old
  present-tense mechanics were rewritten, not just bannered).
- 2026-07-22: Split the agent-facing contracts by decision stage and made Engram solely responsible for internal taxonomy.
- 2026-07-24: Folded the 2026-07-21 runtime memory-saving skill architecture cleanup (commit `41ee37a80`). Recorded the four-way prompt ownership split (`nano-loop` = when, `nano-saving-memory` = quick routing, `agent-memory` = detailed filing, `sandbox-remember` = sandbox loop), the `nano-memory` to `nano-saving-memory` rename and its `NANO_BASELINE` slot, the operator's aggressive-saving decision, the fast inbox path and write boundary, the live `save_memory` framing with the reuse-notice and `EACCES` gotchas, and the open follow-ups. Corrected the note's role-Space-first routing to the project-Space-first rule that landed the same day (`65113ea8d`) and dropped its claim that the guide names a writer-protocol skill. Cross-linked [[memory-systems]], [[save-memory]], [[skill-notes-channel]], an internal note.
- 2026-07-24 (review correction): Fixed four code-checked slips from the merge above and narrowed the top banner. The reuse notice does live in `save-memory.ts`, but the `system/settings.json` `EACCES` rule is agent-facing prose in `agent-memory/SKILL.md` whose real cause is the `writeSettings` path behind `memory_system_settings_set`, not `save_memory` (which never reads settings; `readSettings` swallows read failures); cross-linked an internal note. Added the private `scope: "agent"` skill-note route (`<workspace>/skills/<skill>/NOTES.md`). Corrected the `agent-memory` line count to 75. Narrowed the "every non-sandbox role" claim, since the `engram` and `passthrough` roles carry empty force-load lists in `ROLE_FORCE_DEFAULTS`. Reframed the header banner so it flags only the Historical April 2026 design as superseded rather than underselling the live 2026-07 body.
- 2026-08-01: Removed the routine `agent-memory` detour. `nano-saving-memory` now sends main and every non-sandbox worker directly to the already force-loaded `save_memory` tool, explicitly skips memory and skill searches, relies on the injected primary `READ.md` plus the tool's full guide, and loads an exact returned Workspace writer by name when needed. Removed `agent-memory` from default hints and base-prompt role routers, retired stale persisted hints, and changed failure reminders and active memory routers to the same direct path. A bounded live worker-session inspection showed the old route expanding one ordinary note into a second search, `agent-memory` load, guide request, writer search, writer load and write.
- 2026-08-01 (clarification): `skills_load` now states the supported change route under each resolved skill's `Source:` line. Direct updates review and reconcile attached notes first and are not duplicated; notes-only or unknown routes use `save_memory({ skill, lesson })` without a search for write access.
