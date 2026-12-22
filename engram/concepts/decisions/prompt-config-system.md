---
created: 2026-03-11
updated: 2026-09-14
---

# Prompt Config System

<!-- updated 2026-04-16 fourth slice: new llm_output hook captures Anthropic usage tokens; shared UI token estimator util -->


Per-agent, UI-driven control over every layer of the prompt assembly pipeline. Config stored as `prompt-config.json` in each agent's workspace root.

## Schema (`runtime/src/agents/prompt-config/config.ts`)

```typescript
interface PromptConfig {
  version: 1;
  basePrompt: { mode: "full" | "minimal" | "none" | "custom"; customText?: string };
  bootstrap: {
    standard: Record<string, boolean>;  // e.g. { "AGENTS.md": true, "SOUL.md": false }
    custom: Array<{ path: string; enabled: boolean }>;  // e.g. engram/memory.md
  };
  plugin: {
    jobContext: boolean;
    updates: boolean;
    skillPreload: boolean;
    prependText?: string;
    appendText?: string;
  };
}
```

## How it affects the LLM (two hooks)

1. **`agent:bootstrap` hook** (`plugin/index.ts`) -- fires when Player One assembles workspace files:
   - Filters out files with `missing: true` (do not exist on disk)
   - Removes standard bootstrap files toggled OFF in config
   - Injects enabled custom files from workspace (skips missing silently)
   - Standard files: AGENTS.md, SOUL.md, TOOLS.md, IDENTITY.md, USER.md, MEMORY.md, memory.md (toggleable); BOOTSTRAP.md, HEARTBEAT.md (always loaded)

2. **`before_prompt_build` hook** (`plugin/index.ts`) -- fires before every LLM call:
   - `mode: "none"` -> returns `{ systemPrompt: "." }` (strips entire system prompt)
   - `mode: "custom"` -> returns custom text as system prompt
   - `mode: "full"` -> Player One's default system prompt, plus conditional injection of:
     - Updates directive (if `plugin.updates` enabled and first turn)
     - Skill preload directive (if `plugin.skillPreload` enabled and first turn)
     - Job context (if `plugin.jobContext` enabled and orchestration agent)
     - Custom prepend/append text

## LLM Input Capture

When `diagnostics.promptCapture` is enabled, the `llm_input` typed hook captures
the full payload sent to the LLM:
- `systemPrompt`, `userPrompt` (effective prompt), `historyCount`, `provider`, `model`, `imagesCount`
- Stored in-memory (`llmInputCache` Map) and persisted below
  `<stateDir>/agents/<agentId>/prompt-capture/`, with `latest.json` as the
  agent snapshot; it is never a workspace file.
- Survives gateway restarts via disk fallback only while capture is enabled.
- UI "Capture" button: fire-and-forget sends "REPLY_OK" to agent, polls `prompt-config.system-prompt` RPC every 2s

**`inputTokens` / `outputTokens` (2026-04-16 fourth slice)**: `CapturedLlmInput` gained `inputTokens?: number | null` + `outputTokens?: number | null`. `llm_input` resets both to null when recording a new capture (stale values from a prior turn would misrepresent the fresh capture). NEW `llm_output` hook reads `event.usage` -- Player One forwards `{ input, output, cacheRead, cacheWrite, totalTokens }`. Effective input for display = `input + cacheRead + cacheWrite` (all three buckets are mutually exclusive per-token under Anthropic prompt caching). Updates in-memory cache AND re-persists to `.prompt-capture.json`. Both `prompt-config.system-prompt` and `prompt-config.inspect` RPCs include the new fields. See [Prompt token estimator](../tools/prompt-token-estimator.md) for why these actual counts DON'T replace per-section estimates in the UI.

**Polling gotcha**: the capture is written twice per turn -- once by `llm_input` (sets `capturedAt`, resets tokens to null, saves to disk) BEFORE the LLM call, and again by `llm_output` a few seconds later. A poller that returns as soon as `capturedAt >= startedAt` gets the pre-response state with `inputTokens: null`. Wait 5-10s OR poll until `inputTokens != null` if counts are needed.

### Diagnostic capture gate, retention and Fold boundary (2026-09-14)

Prompt capture is an opt-in diagnostic, defaulting off. When off it allocates
no capture/cache state, writes and reads nothing, and capture RPCs refuse with
`prompt_capture_disabled`; `prompt-config.inspect` still serves configuration
and reports the disabled state so the UI hides only capture controls. Observe
is not a default UI route. The symbol-keyed switch cell is shared by the
gateway and plugin-loader module graphs; deleting a global property is not a
valid test reset because both graphs retain the cell.

Captures are operational diagnostics, not durable search corpus. Retain only
valid 32-hex-named JSON files: at most the 20 newest per agent by mtime and no
older than 30 days, protecting the file just written. `latest.json` is not a
retention candidate.

Legacy root `captures/<32hex>.json` and `.prompt-capture.json` are removed once
by a realpath/directory-entry-safe cleanup: it has strict names, preflight
counts and byte ceilings, sampled JSON validation, dry-run support, no
recursive removal, and refuses the entire run above its limits. Workspace sync
excludes the two anchored legacy paths before cleanup, so a local delete cannot
propagate to a customer drive and a resync cannot reintroduce them. Fold keeps
the same belt-and-braces exclusions; an explicit reindex, never boot, cleans
already-indexed captures.

## Cache

`getPromptConfigCached()` -- 5-second TTL, invalidated immediately on write via `writePromptConfig()`. No restart needed after saving config.

## Role defaults

- main/coordinator/worker: all enabled, engram/memory.md as custom file
- passthrough: mode "none", everything disabled (zero prompt)
- general: added 2026-03-31

## Custom mode default (2026-04-15)

All active agents now default to `basePrompt.mode = "custom"`. The plugin builds
the full system prompt itself through `buildSystemPrompt(...)` and returns it
from `before_prompt_build`, replacing Player One's built-in base prompt. This cut
Dev-host's direct-chat prompt from roughly 40.9k chars to 20.6k chars by removing
duplicated Player One boilerplate already covered by nano skills and security
skills.

Drift prevention has three layers:

- `getDefaultConfig` returns custom mode for active roles.
- `readPromptConfig` coerces stored `full` or `minimal` modes to `custom` in
  memory.
- `enforceCustomModeOnDisk` scans agent workspaces on boot and rewrites drifted
  `prompt-config.json` files.

Important side effect: returning `{ systemPrompt }` from the hook owns the whole
prompt. Client `extraSystemPrompt` riders are dropped. UI pane context now needs
a server-side state RPC and prompt-builder store. See
[custom prompt drops extraSystemPrompt](../problems/custom-prompt-drops-extra-system-prompt.md).

## COMMON_FORCE (2026-03-31)

`COMMON_FORCE = ["skill-learning"]` array in the prompt-config module. Every role in `ROLE_FORCE_DEFAULTS` now includes `...COMMON_FORCE`. Fallback for unknown roles (`getDefaultForceLoadedSkills`) returns `COMMON_FORCE` instead of empty array. This ensures certain skills are force-loaded for every agent role regardless of configuration.

## RPC methods

- `prompt-config.get` -- returns config for agent (falls back to smart default)
- `prompt-config.set` -- validates and writes config, invalidates cache
- `prompt-config.inspect` -- returns sections with content + cached LLM input
- `prompt-config.system-prompt` -- returns cached LLM input (in-memory then disk)
- `prompt-config.defaults` -- returns DEFAULT_CONFIGS map
- `prompt-config.copy` -- copies config between agents

## UI (`PromptTab.tsx`)

Combined config editor + inspector (replaced old PromptInspector + PromptConfigEditor):
- Summary stats: bootstrap tokens, tool schema tokens, skill tokens, total
- Captured LLM input: metadata bar (provider/model, history count, images), system prompt as markdown, user message as markdown
- Base prompt mode: radio buttons (Full/Minimal/None/Custom)
- Bootstrap files: `ToggleableFileSection` cards with toggle switch, expand/collapse, content preview, char/token counts
- Custom files: appear as cards in bootstrap section (kind: "custom") with remove button; add-file input below
- Plugin injection: toggle switches for job context, updates, skill preloading
- Tool schemas: collapsible breakdown by profile and category
- Skills: provisioned and preloaded skill content
- Actions: Save, Reset to Defaults, Copy from Agent

## Key files

- `runtime/src/agents/prompt-config/config.ts` -- types, defaults, the skills and tools
  tier resolvers, read/write/cache, helper functions. Gateway-owned; plugin code
  reaches it through `player-one/plugin-sdk/player-one-prompt-config`. The read cache is one
  per process (`resolveGlobalSingleton`), because the plugin loader evaluates
  this module in a second graph.
- `plugin/index.ts` -- `agent:bootstrap` hook, `llm_input` hook, `before_prompt_build` hook, RPC methods
- `ui/src/components/PromptTab.tsx` -- combined config editor + inspector UI
- `ui/src/monitors/hooks.ts` -- `usePromptConfig`, `savePromptConfig`, `copyPromptConfig`, `getPromptConfigDefaults`
- `ui/src/pages/AgentDetail.tsx` -- Prompt tab in BASE_TABS (always visible)

## Force-disabled files

`FORCE_DISABLED_FILES` in the prompt-config module: `["SOUL.md", "IDENTITY.md", "TOOLS.md"]`. These are always stripped from bootstrap regardless of config. The `agent:bootstrap` hook checks this list before any config-driven filtering. UI shows "we use ROLE.md instead" note on these files.

## ROLE.md injection

ROLE.md is NOT a standard Player One bootstrap file (not in `loadWorkspaceBootstrapFiles`). The `agent:bootstrap` hook injects it as a custom file when enabled in config; no compiled-file patch is involved.

## Dual-evaluation deduplication

Player One evaluates the plugin twice (hooks + gateway contexts), causing the `agent:bootstrap` hook to register and fire twice. Custom file injection deduplicates by tracking absolute paths in a `Set` before pushing.

## globalThis for cross-context state

`llmInputCache` uses `globalThis.__llmInputCache` so the `llm_input` hook (hooks context) and `prompt-config.system-prompt` RPC (gateway context) share the same Map.

## History

- 2026-03-11: Designed; API surface verified; build sequence planned
- 2026-03-15: Fully implemented -- hooks, RPC methods, PromptTab UI, LLM input capture, cache
- 2026-03-19: Fixed capture freshness (globalThis cache); fixed custom file duplication (dedup Set); ROLE.md injection; SOUL.md/IDENTITY.md/TOOLS.md force-disabled; "we use ROLE.md instead" UI note
- 2026-03-31: COMMON_FORCE array added; skill-learning force-loaded for all roles; `general` role added to ROLE_FORCE_DEFAULTS; unknown-role fallback returns COMMON_FORCE
- 2026-04-16 (morning): COMMON_FORCE replaced with composable NANO_* lists (BASELINE / CONFIG / MAIN_EXTRAS / PROSE); prefix-match anchor in skills-visibility.ts
- 2026-04-16 (evening): `NANO_PROSE` removed (anti-ai-voice folded into BASELINE); `NANO_WORKER` added; `nano-remember` added to BASELINE; `NANO_MAIN_EXTRAS` rebuilt (main-flow + main-responsibilities added after approval; silent-reply + identity renamed `nano-main-*`). `stripDeprecatedAgentCoreFromConfig` helper clears dead `agent-core` entries from operator-customised configs. Role-shared skill directories (`plugin/skills-agent/<role>/` -> `~/.openclaw/skills-<role>/`) give location-based visibility; see an internal note.
- 2026-04-16 (late evening): **Sandbox role unified onto the tiered force-load path.** `defaultSandboxConfig()` now returns `skillPreload: true` with `skills.forceLoaded = ["sandbox-agent-core", "sandbox-remember"]` (previously `skillPreload: false`, kernel delivered via Player One native injection path). `ROLE_SKILL_DIRS` in `skills-sync.ts` adds `"sandbox"`. Sandbox kernel skills moved into `plugin/skills-agent/sandbox/`. Per-agent kernel customisation is now trivial (each sandbox agent's `prompt-config.json` is independent). `SANDBOX_FORCE` in the prompt-config module is the source of truth; `SANDBOX_DEFAULT_SKILLS` removed from `agent-create.ts`; sandbox-remember migration removed from `agent-provision.ts`. `buildForceLoadedSection` in `skills-prompt-builder.ts` stripped per-skill `### <name>` headers and `## Force-loaded Skills` wrapper -- force-loaded content renders as plain system prompt text (blank-line-separated frontmatter-stripped bodies).
- 2026-04-16 (fourth slice): **Token estimator + real `usage` counts.** New shared UI util `ui/src/lib/estimateTokens.ts` replaces three duplicated local copies (PromptInspector / PromptTab / PromptConfigEditor) that used `chars / 3.5` (over-counted by ~15%); server-side `Math.ceil(chars / 3.5)` in `plugin/index.ts` prompt-inspect bumped to `/4`. `CapturedLlmInput` + `BaseSystemPromptCache` gained `inputTokens` / `outputTokens`; new `llm_output` hook reads Anthropic `usage` (`input + cacheRead + cacheWrite` for effective input) and re-persists the capture. `prompt-config.system-prompt` + `prompt-config.inspect` RPC payloads include the new fields. UI pattern: per-section tokens stay char/text-based (describe visible content); actual counts surface as a separate green "last turn: X tok in, Y tok out" pill because `inputTokens` is full LLM input (system + tools + history + user message), NOT system-prompt-only -- conflating them would double-count. See [Prompt token estimator](../tools/prompt-token-estimator.md).
- 2026-04-15: Custom mode became the enforced default for active agents, cutting
  Dev-host's direct-chat prompt roughly in half. This also made client
  `extraSystemPrompt` riders ineffective under custom mode.
- 2026-05-11: **work-router demoted from force-load to hint** on `main` and `coordinator`. The skill (23KB on disk, ~26KB rendered) was 41% of dev-host's main system prompt and pushed total input to 37k tokens. It only matters on a subset of turns (real work classification), and the pointer to "load it before doing anything beyond a question or quick lookup" already lives in `nano-main-flow`. Hint-only means LLM still sees title + description; `skills_load("work-router")` pulls the body on demand. **General rule from this**: force-load is for the always-on operating contract (identity, loop, save, security). When a skill is large AND only relevant on certain paths, prefer hint + pointer over force-load.
