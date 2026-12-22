---
created: 2026-03-26
updated: 2026-04-14
---

# Agency System Reference Skill

Self-reference skill system that lets agents query knowledge about the platform itself. Follows the google-workspace router + child skill pattern.

## Structure

- **Core router**: `plugin/skills/agency-system/SKILL.md` -- ~50 tokens in prompt, always loaded
- **10 child skills**: `plugin/skill-data/agency-*/SKILL.md` -- zero tokens until read via `skills_search`
- Total: 1,504 lines across 11 files

## Children

| Skill slug            | Covers                                           |
| --------------------- | ------------------------------------------------ |
| agency-architecture   | Overall system architecture, deployment topology |
| agency-orchestration  | Job orchestration plugin, coordinator lifecycle  |
| agency-gateway        | Gateway client, protocol, patches                |
| agency-agents         | Agent config, profiles, capabilities             |
| agency-workspaces     | Workspace types, templates, sync                 |
| agency-skills-prompts | Skill system, prompt assembly pipeline           |
| agency-models-auth    | Model selection, auth, OAuth flows               |
| agency-voice          | Voice runtime, pipeline, tunnel architecture     |
| agency-memory-search  | Engram, Fold, search indexer                     |
| agency-deploy         | Deployment commands, Docker, build-host                 |

## Integration

- Replaced `workspace-guide` in COMMON_HINTS with `agency-system`, so all agents get it hinted
- workspace-guide practical content (tool names, workspace:// links, workflow) merged into the agency-workspaces child skill

## Plugin identity injection

The parent skill's routing table is also embedded in the plugin's `prependSystemContext` identity block (injected via `before_prompt_build` for all agents). This gives every agent a summary of what child skills exist without consuming skill prompt tokens. See [runtime identity patch](../workflows/runtime-fork.md#identity-patch-2026-03-26).

## Content sourcing

Content drawn from engram concepts, Fold semantic search results, and direct source file verification.

## Skill content updates (2026-04-03)

- agency-workspaces: added `preview_url` to tools list, "Choosing between workspace_preview and preview_url" guidance section
- agency-system: added "Running websites" guidance for `preview_url`

### Corrections found during verification

- `MINIMAL_BOOTSTRAP_ALLOWLIST` now contains `AGENTS.md`, `ROLE.md`, `USER.md` (not the old `SOUL.md`/`TOOLS.MD`/`IDENTITY.md` -- engram concept an internal note was stale on this point, now corrected)
- `defaultModelForProvider` verified: anthropic/claude-opus-4-6, openai-codex/gpt-5.4, google/gemini-2.5-pro, xai/grok-3

## Reference-areas table update (2026-04-14)

Communication row added to the reference-areas table in `plugin/skills/agency-system/SKILL.md`. Agents now see "Communication" as an entry point whenever the user asks about notifications, reaching the operator, or connecting a channel. The linked `communication` skill (in `plugin/skills/communication/SKILL.md`, a deferred core-tier skill) holds the full routing table and channel list.

### Skill architecture reinforced

- `agency-system` is the always-in-prompt router. It should contain ONLY pointers, never substantive content.
- Per-subsystem detail lives in deferred skills loaded on demand.
- Per-channel connect flows (`whatsapp-connect`, `email-connect`) are their own focused skills that the communication skill links to.
- `communication` uses `plugin/skills/` (public) not `plugin/skill-data/` (private) because agents need to discover it via search.
