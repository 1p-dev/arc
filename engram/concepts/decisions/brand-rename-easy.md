---
created: 2026-04-21
updated: 2026-10-19
---

# Brand rename: Agency Agent -> Easy

This page records the April 2026 brand rename (Agency Agent to Easy) and the skill-id cascade it needed. The product has since been renamed again, to Player One (`1p`), on 2026-10-14: the current rulings, spellings, sweep tool and host-window lessons are in an internal note. Read what follows as history: it says "Easy" where the April and September decisions said it.

## 2026-09 runtime rename clarification

The original prose-versus-identifier split remains useful, but it is no longer a freeze on every internal name. The September programme made `runtime/` the canonical code home and Easy the preferred spelling for new configuration, paths, and environment reads, while keeping explicit legacy aliases for existing installs. Existing state trees are not mass-renamed: first boot may create safe adjacent aliases, and mounted or environment-pinned layouts are left untouched. Legacy environment names stay accepted until an explicit infrastructure decision ends compatibility.

The plugin-to-gateway migration is complete; references to its old source tree are historical unless a compatibility delivery path explicitly says otherwise.

The Easy and OpenClaw spellings now survive only as legacy inputs. Operator ruling 45 is to read old spellings and write new ones; the tool-input shims that implement it for user free text are in [legacy-names-read-old-write-new](legacy-names-read-old-write-new.md).

User-facing brand renamed from "Agency Agent" to "Easy" on 2026-04-21. The decision applies to UI, public docs, and LLM-facing skill prompts. Internal identifiers (git remotes, Docker images, Fold slug, localStorage keys, package.json names) were intentionally kept because renaming them costs more than it gains. The local working directory was later renamed from `agency-agent/` to `easy/`; that change is filesystem-only and does not affect any of the identifiers above.

## Skill ID rename

Twelve skills were renamed `agency-*` -> `easy-*`:

| Old                      | New                   |
| ------------------------ | --------------------- |
| `agency-system` (parent) | `easy-system`         |
| `agency-architecture`    | `easy-architecture`   |
| `agency-orchestration`   | `easy-orchestration`  |
| `agency-gateway`         | `easy-gateway`        |
| `agency-agents`          | `easy-agents`         |
| `agency-workspaces`      | `easy-workspaces`     |
| `agency-skills-prompts`  | `easy-skills-prompts` |
| `agency-models-auth`     | `easy-models-auth`    |
| `agency-voice`           | `easy-voice`          |
| `agency-memory-search`   | `easy-memory-search`  |
| `agency-deploy`          | `easy-deploy`         |
| `agency-context-search`  | `easy-context-search` |

The 2026-10-14 sweep to Player One renamed all twelve again, `easy-*` to `player-one-*`; they live under those names in `runtime/assets/skills/` and `runtime/assets/skill-data/`.

## What counts as brand prose vs internal identifier

Brand prose: anything a user or an LLM reads as the product name. UI titles, manifest name, meta tags, docs prose, skill prompt identity lines, package descriptions.

Internal identifier: anything that couples to filesystem paths, URLs, package registries, storage keys, or external services. Renaming these breaks reachability without any brand benefit.

The split was intentional and negotiated. Future renames should apply the same test: "would a user see this, or is it only code talking to code?"

## Cascade when renaming a skill

1. Directory rename via `git mv`.
2. Frontmatter `name:` (safety: in April, `plugin/index.ts` normalised this at skill sync, so drift was self-healing; that file is gone with the plugin directory).
3. Parent skill's child table (if it's a child).
4. `runtime/src/agents/prompt-config/config.ts` hinted/core lists.
5. Sibling skills that name the renamed skill by ID.
6. `AGENTS.md` skill-table entries.
7. Cross-project references: `nano-main-identity`, `sandboxed-agent`, `system-knowledge`, `things-we-can-do`, `memory-main`.
8. Final grep for the old ID; exclude `engram/` and an internal plan since those are historical.

## Session safety note

Running agent sessions cache skill blobs at boot. After a skill rename, cached sessions keep serving the old ID until the gateway restarts and re-syncs skills. Ship the rename with a gateway restart, not mid-session.
