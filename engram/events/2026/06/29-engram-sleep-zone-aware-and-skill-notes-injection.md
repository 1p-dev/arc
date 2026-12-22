---
date: 2026-06-29
topic: the engram sleep agent is now woken by zone work (not just inbox count), skips spawning when nothing's pending, and its brief injects the skill's NOTES.md for self-heal; plus the manifest-shape gotcha and the live dev-host test method
---

# Engram sleep path made zone-aware + skill-notes injection

Continues an internal note. All live on dev-host (commits `93a0552a`, `89a269ee`). Files: [memory-systems.ts](../../../../plugin/src/memory-systems.ts), [memory-systems-sleep.ts](../../../../plugin/src/memory-systems-sleep.ts), [engram/SKILL.md](../../../../plugin/skills/engram/SKILL.md).

## The bug the live test exposed

Zones made the old assumption wrong. `findSleepCandidates` only fired when **inbox files > 0**, and `buildEngramBrief` hardcoded `"(empty — nothing to do; call sleep_complete immediately)"` for an empty inbox. So a `user/` (organize-once) drop — which never touches the inbox count — **never triggered a sleep, and a forced sleep bailed**. Zone-only drops were never organized. Found by planting a fixture on dev-host and watching the second run no-op.

## The fix: a deterministic, agent-free "is there work?" check

`memorySystemPendingWork(row)` → `{ inboxFiles, organizeOnce[], hasWork }`. Work = inbox files **OR** an organize-once zone (e.g. `user/`) holding files not yet in its `<zone>/.organized.json` manifest. Sharded/untouched never count. Wired into:
- **`findSleepCandidates`** — also fires (immediately, new `reason: "zone"`) on a fresh organize-once drop, since it never reaches the inbox count. (Operator picked "immediate" over time-gated.)
- **`runSleepFor` pre-spawn guard** — if `!hasWork`, return `status:"skipped", message:"no pending work"` **before** acquiring the lock / spawning. We no longer wake an agent just to have it call sleep_complete. This was the operator's explicit ask: "detect BEFORE the agent runs if anything actually needs it."

## Skill notes were never reaching the agent — and how to fix that anywhere

Non-obvious, reusable fact: **`buildForceLoadedSection` renders `stripFrontmatter(s.content)` — skill BODY only, never `NOTES.md`.** So `preloadSkills` (the engram agent has `preloadSkills:["engram","agent-memory"]`) puts the skill body in the prompt but **drops its notes**. The runtime `skills_load` tool *does* append notes (`formatHit` → `## Skill Notes`) via `resolveSkill(name, ws, agentId)` + `readSkillNotes(dir)` from [skill-resolution.ts](../../../../plugin/src/skill-resolution.ts). So to get a skill's self-heal notes into a *spawned* agent without a runtime tool-load, call that same pair and inject. `buildEngramBrief` now does this (best-effort; absent NOTES.md → skipped). General lesson: **preload = body only; notes need explicit injection.**

The brief also dropped the hardcoded "nothing to do" and now describes the concrete pending work (the fresh zone files). WRITE.md/READ.md stay embedded as *data* (the per-system filing contract) — that's not the "hardcoding" the operator objected to.

## Gotcha: the .organized.json manifest is agent-written and shape-unstable

The engram agent wrote the manifest as `["user/x.md", …]` one run and `[{original, filed, organized_at}, …]` the next. The first parser only accepted string entries → object form read as empty → filed files looked "fresh" → the system stayed a candidate and **re-triggered forever** (defeating the guard). Fix: `readOrganizedManifest` now **collects every string anywhere in the JSON** (`collectStringsDeep`), so a file's filed path marks it settled regardless of shape; the skill was also pinned to `{ "organized": ["<current path relative to memory/>"] }`. Lesson: **anything an LLM writes that the backend later parses must be shape-tolerant** (collect-all-strings, not a fixed schema).

## Live test method on dev-host (reusable)

Plant a throwaway system via SSH at `~/.openclaw/workspaces/main/memories/<slug>` (contract files + `system/settings.json` with `zones` + low thresholds) → `memory_systems.scan` to register (validates title/summary extraction) → `memory_systems.sleep_trigger` runs the **real deployed engram agent** → inspect the tree via SSH → `memory_systems.delete` + `rm -rf` to clean up. RPCs via `cd tests && node ../debug/openclaw-test/rpc-debug.mjs <method> '<json>'`. Verified: title from first heading (any level), summary from `## Summary`, all four zone policies, hands-off on settled files, re-arm on a new drop, and the pre-spawn skip. `sleep_trigger` returns `status:"spawned"` and runs async — poll the filesystem, don't await.
