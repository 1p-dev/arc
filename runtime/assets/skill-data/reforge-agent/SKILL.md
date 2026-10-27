---
name: reforge-agent
description: "Rebuild ONE existing agent from a current PEK pack — refresh only the pack-origin template parts (its skills, ROLE.md, welcome + example prompts, avatar) while preserving ALL of the agent's own state: every memory, every skill note, USER.md, AGENTS.md, IDENTITY.md. Load when the operator has agreed to rebuild older-template agents with the newer packs (the 0.3.53 update's reforge step drives it, one agent at a time). Backup-first, copy-verify, never delete an original."
metadata:
  player-one:
    emoji: "🔁"
---

# Reforge an agent from a current pack — safely

## The one rule (read this first)

A reforge does exactly one kind of thing: it **writes** a short, fixed list of files. Nothing else.

- `ROLE.md`
- `skills/<slug>/SKILL.md` — one file per pack skill
- `welcome-pek.md`, `example-prompts.md`
- `prompt-config.json`

That is the **entire** write set. **Never move anything. Never delete anything. Never copy or delete a `skills/<slug>/` folder** — write the single `SKILL.md` inside it, so the sibling `NOTES.md` (the agent's own memory) is never at risk. Because the memory tree, every `NOTES.md`, `USER.md`, `AGENTS.md` and the identity are **not in that list**, the reforge structurally cannot lose them: it never goes near them.

Two backstops on top of that: **back up each file before you overwrite it**, and after the rebuild **check the memory tree is byte-identical** to before — if a single byte changed, restore from the backup. Losing a memory or a note is the one unrecoverable mistake; this design makes it impossible, not merely unlikely.

**This is LLM work, done with your eyes open — never one big script.** The whole reason this is a skill and not a tool is that the surfaces vary too much for mechanical rules: an operator sentence inside a ROLE.md, a hand-tuned example prompt, a stub that isn't quite a stub. So: one agent at a time means literally that — never write a single script that rebuilds several agents (or an agent's whole file set) in one shot, and never decide a file's fate by keyword or size heuristic. Look at each file, judge it, write that one file. Small commands to copy/hash/verify one file at a time are fine; an unattended sweep is not. (A live 0.3.53 run bulk-scripted seven rebuilds — it got away with it, and it was still wrong.)

## What a reforge is for

An older-template agent can be rebuilt with the newer PEK pack that fits it: fresher skills, a sharper ROLE, better starter prompts. You refresh only the pack-origin parts above and leave everything the agent has made its own untouched. Run it on **one agent at a time**, only for a confident pack match, never on a custom agent with no clean match.

## Before you touch anything

- **Confident match only.** You are given the agent and the single pack that clearly fits its craft. If the match was ever in doubt, you should not be here — skip it and report.
- **Not mid-sleep.** If the agent's memory is consolidating (a running engram / sleep in progress), stop and revisit later. A rebuild during a sleep pass can corrupt both.
- **Resolve the real workspace.** Take the agent's registered workspace path (it is not always `workspaces/<id>` — some agents live at `agents/<id>/workspace` or a custom mount).
- **Read the pack read-only.** Use `forge_pack_open` to read the matched pack's `ROLE.md`, its `skills/<slug>/SKILL.md` bodies, `welcome-pek.md`, and `example-prompts.md`. Never install a pack you could not read cleanly.

## What you refresh vs what you never touch

**Refresh from the pack (template parts only — back up each first):**

- `skills/<slug>/SKILL.md` for every skill the pack ships — the `<craft>-core` router and its branch skills.
- `ROLE.md` — the pack's role scaffold.
- `welcome-pek.md`, `example-prompts.md` — but skip `example-prompts.md` if the operator clearly tuned it.
- The picture is not a file: it is on the agent's contact card, and writing `avatar.webp` changes nothing. Leave it (the default); only when the operator asks for the pack's picture, set it with `avatar_set`.
- `prompt-config.json` `skills.forceLoaded` → the new `[<craft>-core]` (back up the file first). Never re-add retired skills (`agent-core`, `nano-remember`, `work-router`).

**Never touch (the agent's own state — this is the whole point):**

- The memory: `fold/engram/` and any older `engram/`, `memory/`, `MEMORY.md` — the entire tree, and `memory.md` from the first `## Core` heading down.
- The Fold index and the system's registry row (slug, `fold_project_id`, endpoint, token). Never detach, re-index, re-register, re-home or rename it.
- **Every `skills/*/NOTES.md`** — those are the agent's own accumulated notes. No pack ships a `NOTES.md`, so any you find is pure memory. This is why you refresh a skill by writing its `SKILL.md` **only** — never copy or remove a skill folder wholesale.
- `USER.md` (owner facts), `AGENTS.md` (the operator's own file — it does NOT come from a pack), `IDENTITY.md` / the stored identity (avatar + emoji).
- `auth-profiles.json`, `agent.json`, sessions, captures, `KNOWLEDGE/`, and any skill body the operator hand-edited.

## Per-agent procedure

1. **Inventory.** Build a manifest — relative path, byte size, content hash — of every file you might change (each pack `SKILL.md` target, `ROLE.md`, `welcome-pek.md`, `example-prompts.md`, the avatar, `prompt-config.json`) AND the neighbours you must protect (every `skills/*/NOTES.md`, the whole memory tree, `USER.md`, `AGENTS.md`, the identity file). Record the memory tree's file count + total bytes now; you will check it is byte-identical at the end.
2. **Back up.** Copy every file you are about to overwrite into `<ws>/.reforge-backup/<timestamp>/` (preserving relative paths), and verify each copy matches (size + hash) BEFORE writing anything new.
3. **Refresh the skills — one `SKILL.md` at a time.** For each skill in the pack: ensure `<ws>/skills/<slug>/` exists, then write **only** `<ws>/skills/<slug>/SKILL.md` from the pack. A brand-new branch skill: write it. An existing one: replace its `SKILL.md`, and leave its `NOTES.md` and any sibling files exactly as they are. Never delete or recursively copy over a skill folder.
4. **Refresh ROLE + prompts.** Write the pack's `ROLE.md` (keep any clearly operator-added section by merging, not clobbering). Write `welcome-pek.md`. Write `example-prompts.md` unless the operator tuned it. Refresh the avatar only if it was never customised.
5. **Point the config at the new pack.** Set `prompt-config.json` `skills.forceLoaded` to the new `[<craft>-core]`. Drop any orphaned old-pack slugs from the list, but do NOT delete their skill folders (their `NOTES.md` stays). Never re-add a retired skill.
6. **Verify: the pass/fail gate.** Re-inventory. The rebuild passes for this agent ONLY if: the memory tree is byte-identical to step 1 (same count, same bytes), an owner `context_search` with `raw: true` still returns hits (the index survived), every `NOTES.md` is still present, and `USER.md` / `AGENTS.md` / the identity file are unchanged. Anything less is a FAIL.
7. **On any FAIL, mismatch, tool error or interruption:** STOP. Restore the overwritten files from `<ws>/.reforge-backup/<timestamp>/`, leave the agent as it was, do not change `prompt-config.json` or the registry, and report the agent + the exact paths. A half-rebuilt agent restored from backup is fine; a lost note is not.
8. **Record** the outcome for the closing report (rebuilt / skipped-no-confident-match / skipped-busy / failed-and-restored). Keep the `.reforge-backup/` folder until the operator has confirmed the agent is happy.

## Refreshing a file safely (backup → verify → never delete)

Same discipline as `migrate-memory-systems`, but here the danger is an OVERWRITE, not a move:

- Never overwrite a file whose current copy you have not first backed up AND verified.
- Never `cp -r` or `rm -r` a `skills/<slug>/` folder — write the single `SKILL.md`. The sibling `NOTES.md` is the agent's memory.
- Never delete an original on a "probably fine". If verification does not pass, restore from backup and leave the agent untouched.
- The memory tree is read-only for the whole pass. If your post-check shows it changed by even one byte, treat it as a failure and restore.

## Hard constraints

- One agent at a time, one file at a time, judged with the file in front of you. No bulk scripts, no keyword/size heuristics. Confident match only. Never a custom agent with no clean pack.
- Never touch the memory, the notes, `USER.md`, `AGENTS.md`, or the identity.
- Fail-closed: no clean verify, no rebuild — restore and report.
- Keep the operator out of it. The 0.3.53 step already asked them once; you just do the careful work and report at the end.
