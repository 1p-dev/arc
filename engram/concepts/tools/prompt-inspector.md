---
created: 2026-03-10
updated: 2026-03-15
---

# Prompt Inspector

Dev-mode-only tab on the Agent Detail page (`ui/src/components/PromptInspector.tsx`) that shows the full prompt budget breakdown for each agent.

## Developer mode

Cookie-based feature flag (`aa-dev-mode`, 1-year TTL). Toggled in Settings > Appearance. `DevModeContext` (`ui/src/contexts/DevModeContext.tsx`) wraps the app, exposes `useDevMode()` hook. Controls visibility of: Sessions page in sidebar, Prompt tab on Agent Detail page.

## Budget categories

1. **Bootstrap files** -- workspace files injected every turn by `loadWorkspaceBootstrapFiles()`. Full list: AGENTS.md, SOUL.md, TOOLS.md, IDENTITY.md, USER.md, HEARTBEAT.md, BOOTSTRAP.md, MEMORY.md, memory.md. Sub-agents get only MINIMAL_BOOTSTRAP_ALLOWLIST (AGENTS, TOOLS, SOUL, IDENTITY, USER).

2. **Tool schemas** -- JSON definitions per `tools.profile` setting:
   - `full`: ~60 tools, ~24k tokens
   - `coding`: ~15 tools, ~6k tokens (default for non-passthrough agents as of 2026-03-10)
   - `messaging`: ~5 tools
   - `minimal`: ~1 tool
   - Each schema ~400 tokens. Shows global deny list, per-agent deny/alsoAllow overrides.

3. **Skills** -- two sources:
   - **Provision skills** (from `openclaw.json` agent `skills` array) -- listed in `<available_skills>` XML in system prompt; agent reads SKILL.md on demand
   - **Preloaded skills** (from `agent-registry.ts` `preloadSkills`) -- content read automatically at first turn via `before_prompt_build`
   - Content fetched via `skills.content` gateway RPC with char counts and token estimates

4. **Total** -- sum of all three categories

## Gateway RPCs

- **`skills.content`** -- reads SKILL.md files by name. Searches `~/.openclaw/skills/` first, falls back to bundled `plugin/skills/`. Strips YAML frontmatter. Caps at 50 names per call.
- **`agents.profiles`** (enriched) -- now reads `openclaw.json` to merge `provisionSkills` (agent's skills array), `toolsConfig` (profile/allow/deny), and returns `globalToolsConfig`.

## Key implementation detail

Original version had hardcoded `skillAudience()`, `roleToAudience()`, and `CORE_SKILL_NAMES` for guessing which skills applied. Replaced with real data from `profile.provisionSkills` and `profile.preloadSkills` in the enriched agents.profiles response.

## Files

- `ui/src/components/PromptInspector.tsx` -- the component
- `ui/src/contexts/DevModeContext.tsx` -- dev mode context
- `ui/src/pages/AgentDetail.tsx` -- hosts the Prompt tab
- `plugin/index.ts` -- skills.content RPC, agents.profiles enrichment
- `runtime/src/agents/skills/sync.ts` -- exports `resolveSkillsDirCandidates(bundledRoots)` for the bundled fallback; the plugin wrapper supplies the roots

## History

- 2026-03-10: Created. Replaced hardcoded skill logic with real agent data. Tool schema estimates added.
- 2026-03-10: Skills picker UI enlarged (w-96, max-h-72, two-line layout). preloadSkills storage moved to pluginData.
- 2026-03-15: Superseded by PromptTab (combined config editor + inspector). See [Prompt config system](../decisions/prompt-config-system.md).
