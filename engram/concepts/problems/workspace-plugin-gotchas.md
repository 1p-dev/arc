---
created: 2026-02-23
updated: 2026-06-10
---



# Workspace Plugin Gotchas

Problems encountered when deploying Player One workspace plugins (`.openclaw/extensions/`).

## configSchema required in JSON manifest

The `1p.plugin.json` manifest must include `configSchema` even if the plugin has no config. Without it, the plugin fails to load silently.

**Fix:** Add `"configSchema": { "type": "object", "additionalProperties": false, "properties": {} }` to the JSON manifest.

## TypeBox not resolvable

Workspace plugins run in a separate context and cannot resolve `@sinclair/typebox` from Player One's internal `node_modules`. Importing TypeBox in plugin code causes a module-not-found error at runtime.

**Fix:** Replace all TypeBox schemas (`Type.Object(...)`, etc.) with plain JSON Schema objects. This applies to tool parameter schemas and any validation schemas.

## Gateway restart required

After deploying or updating a workspace plugin, the Player One gateway must be restarted for the plugin to load. Hot-reloading is not supported for workspace plugins.

**Fix:** `systemctl --user restart player-one-gateway` (or equivalent).

## SSH heredoc required on Windows

When running remote commands via `ssh -T <deploy-host>` from Windows, the local PATH (containing `Program Files (x86)` with parentheses) can leak into the remote shell and cause bash syntax errors.

**Fix:** Use heredoc (`ssh -T <deploy-host> << 'REMOTECMD'`) or single-quoted commands to prevent variable expansion of the local environment.

## Symlinks invisible to plugin discovery

`fs.readdirSync` with `withFileTypes: true` returns `Dirent` objects where `isDirectory()` returns `false` for symlinks. The plugin discovery code skips anything that is not a real directory. A symlink from `~/.1p/extensions/team-orchestration` to the plugin source was silently ignored.

**Fix:** Copy the plugin directory rather than symlinking. For a proper fix, discovery should call `entry.isSymbolicLink()` and then `fs.statSync()` to follow the link.

See [sub-agent tool visibility](sub-agent-tool-visibility.md) for the full root cause chain.

## Tool policy pipeline filters out plugin tools

The `coding` profile has an explicit allowlist of 15 core tools. Plugin tools not in that list get filtered even when the plugin is discovered.

**Fix:** Add `tools.alsoAllow: ["group:plugins"]` to global config in `~/.1p/1p.json`. Code fix: auto-include plugin tools when `stripPluginOnlyAllowlist` is set in `runtime/src/agents/tool-policy-pipeline.ts`.

## Player One submodule is read-only

The `player-one/` directory is a git submodule and must never be modified. User explicitly stated: "DO NOT MODIFY SUBMODULE". Any gateway-side fixes (e.g. truncating `taskLabel` in `subagent-announce.ts`) must be done upstream in the OpenClaw repository, not in the submodule.

## Session key canonicalisation mismatch

The gateway prepends `agent:<agentId>:` to all session keys. A plugin-generated key `subagent:job-<jobId>-<runId>` becomes `agent:coordinator:subagent:job-<jobId>-<runId>`. If you store session keys, add a sync mechanism (e.g. in `before_prompt_build`) to detect and update mismatches. Confirmed via E2E testing (2026-03-01): event subscriptions must use the canonical form.

## Agent config rejects unknown keys (Player One v2026.3.7+)

Player One validates `openclaw.json` against a strict schema. Storing custom fields (e.g. `preloadSkills`) directly on agent entries or as unknown top-level keys (e.g. `pluginData`) causes a gateway crash loop on startup.

**Fix:** Do not write to `1p.json` at all for plugin-specific data. Use a plugin-owned file (`plugin-state.json`) in the state directory (`api.runtime.state.resolveStateDir()`). See [Plugin state persistence](../decisions/plugin-state-persistence.md) for the full migration pattern.

## Strict agent config shape can brick startup

Any helper that writes agent entries must match Player One's strict agent schema. Extra fields or wrong shape can make the gateway reject config on every boot.

**Fix:** Validate generated agent entries against existing accepted shapes before writing. For auto-provisioned system agents, keep the entry minimal: id/name/workspace/agentDir/skills/identity/subagents/tools profile and allowlist as needed, with no plugin-only fields.

## Tool profile allowlist blocks plugin tools

The `coding` tool profile uses a whitelist. Plugin-registered tools (`job_status`, `task_claim`, `workspace_read_file`, etc.) are not on it, so they silently disappear from the agent. The coordinator loses all job management tools and falls back to raw RPC calls.

**Fix:** Add `"alsoAllow": ["group:plugins", "web_search", "web_fetch", "browser", "message", "agents_list"]` to the agent's `tools` config alongside `"profile": "coding"`.

## ensureCoreAgents config write triggers restart before callbacks run

`ensureCoreAgents()` writes to `1p.json` (agent config), which triggers an automatic gateway restart. Any `.then()` callbacks chained after the config write are killed mid-flight. This makes it unsafe to chain initialisation work (profile hydration, data seeding, etc.) on `ensureCoreAgents`.

**Symptom:** code after `await ensureCoreAgents()` or in `.then()` chains never executes. The gateway restarts, re-runs the plugin init, hits `ensureCoreAgents` again, which detects no changes needed, and only then does the rest of init complete. On first run (when config changes are needed), the post-ensureCoreAgents code is lost.

**Fix:** run any initialisation that must survive a restart as an independent IIFE, not chained on `ensureCoreAgents`. Use a promise (e.g. `profilesReady`) to gate RPC handlers that depend on the result. The IIFE will re-run on the restarted process and complete normally because `ensureCoreAgents` will be a no-op on the second run.

**Example:** profile hydration in `plugin/index.ts` -- moved from `.then()` chain on `ensureCoreAgents` to independent IIFE with `profilesReady` promise gating the `agents.profiles` RPC.

## Never use process.exit() in plugin code

Calling `process.exit()` kills the entire gateway process. To trigger a restart from plugin code, write to `1p.json` -- specifically set `env.vars.PLAYER_ONE_RESTART_AT` to the current ISO timestamp. The config file watcher detects changes and restarts automatically.

Key details from Player One's `config-reload-plan.ts`:
- `meta.*` changes are **no-op** (will not trigger restart)
- `agents.*` changes are **no-op** (will not trigger restart)
- Unknown top-level keys (e.g. `_pluginRestart`) crash the gateway -- config validation rejects them
- `env.vars.*` matches **no reload rule**, so the reload planner treats it as an unknown change and triggers `restartGateway = true`

**Timing:** call `respond()` first, then `setTimeout(() => { /* write config */ }, 500)` to let the response flush before the restart kills the process.

## Cross-volume Docker symlink write loss

Writing through a symlink that spans Docker volumes (e.g. `/data/state/` -> `/home/node/.1p/`) creates a new regular file at the symlink location instead of updating the target. On container restart, `docker-setup.mjs` recreates symlinks, replacing the regular file with a dangling pointer to the empty canonical.

**Fix:** always write to the canonical path directly, never through the symlink. Use `fs.openSync` + `fs.writeSync` + `fs.fsyncSync` to guarantee disk flush before triggering a restart (SIGUSR1).

See [Fresh install double-restart](fresh-install-double-restart.md) for the full three-bug interaction.

## Plugin can't resolve `player-one/plugin-sdk` (bare-metal)

On bare-metal deploys, module resolution from the workspace plugin directory (`~/.openclaw/extensions/team-orchestration/`) cannot find the gateway package. The plugin bundle requires `player-one/plugin-sdk/*` (the pre-rename `openclaw/plugin-sdk/*` is still accepted for one release) but there is no `node_modules/player-one` or `node_modules/openclaw` in the plugin's resolution path.

**Fix:** symlink both `~/.openclaw/extensions/team-orchestration/node_modules/player-one` and `.../node_modules/openclaw` -> the gateway install dir (`$OPENCLAW_DIR`, e.g. `~/.npm-global/lib/node_modules/openclaw`). Both links realpath to one directory, so the two spellings load one module. The links are required for bare-metal plugin deploys, for `player-one-models` as well.

Discovered during v2026.3.23-2 upgrade. Likely triggered by the upstream Plugin SDK surface change (`player-one/extension-api` removed, imports now use `player-one/plugin-sdk/*`).

## Config validation: `browser.profiles.chrome.driver: "extension"`

Chrome extension relay was removed in upstream v2026.3.22. The `"extension"` value for `browser.profiles.chrome.driver` is no longer valid and causes a config validation error on startup.

**Fix:** change to `"existing-session"` in `1p.json`. Valid values: `"openclaw"`, `"clawd"`, or `"existing-session"`.

## Native skills leak into prompt via Player One injection

Player One's `resolveWorkspaceSkillPromptState()` injects non-DMI skills from all 6 sources into `<available_skills>`. User-installed and bundled skills lack `disable-model-invocation: true`, so they leak into prompts alongside the plugin's own tiered skill system. Became visible after an earlier fork rebase to v2026.3.23-2.

**Fix:** set `skills.limits.maxSkillsInPrompt: 0` in `1p.json` during `ensureSkillsEnabled()`. The nullish coalescing operator (`??`) in `workspace.ts` respects explicit `0`. The plugin's `before_prompt_build` hook exclusively manages skill visibility.

**Timing:** config is written during `register()`, but the gateway may have already loaded config. First startup after a fresh install will not suppress -- the second restart will.

See [Native skills prompt suppression](native-skills-prompt-suppression.md) for full details.

## Plugin method scope defaults to operator.write

Player One's `authorizeOperatorScopesForMethod()` in `method-scopes.ts` defaults
unclassified plugin methods to `operator.write`. This was lowered from an older
admin fallback, but it still means semantically read-only plugin methods
(`onboard.status`, `session_index.list`, etc.) reject `operator.read` callers.
The plugin SDK has no scope parameter on `registerGatewayMethod`, so plugins
cannot lower a method to read-only by themselves.

**Symptom:** reduced-scope diagnostics or future read-only operator sessions can
see scope errors on plugin status probes. If the UI treats the failed probe as
"keep previous state", gates can render nothing.

**Current fix boundary:** The runtime patch keeps the fallback at write, which is safe
because explicitly classified admin methods resolve first. A full fix needs
plugin method scope declarations or core method-scope classification for
plugin-owned read probes.

**Config lesson:** do not solve plugin method-scope failures by weakening auth
config. Fix the method-scope classification instead.

## Plugin loaded 4x from different callsites

Player One loads workspace plugins from 4 separate callsites: `server-plugins.ts` (gateway startup), `run.ts` (per-agent runner), `compact.ts` (compaction), and `config.ts` (config operations). Module-level side effects (e.g. `registerService`) re-execute each time, creating duplicates.

**Symptom:** orchestration service timers registered 4x, amplifying resume attempts by 4x. Any plugin code with side effects in the module scope will multiply.

**Fix:** `globalThis` singleton guards on all side-effectful registrations. Same pattern Player One uses internally in `hook-runner-global.ts`.

```typescript
if (!globalThis.__orchestrationServiceRegistered) {
  globalThis.__orchestrationServiceRegistered = true;
  api.registerService({ ... });
}
```

## 18. workspace_write_file missing event emit (2026-04-02)

`workspace_write_file` tool in `workspace-files.ts` never called `emitWorkspaceFilesUpdated()` after successful writes. The UI `FilePreviewPane` was listening for the `workspace.files.updated` event to trigger auto-refresh, but it never arrived. Fix: added the emit call after successful writes.

**Also fixed double-blink on refresh:** debounce on revision bumps (initially 300ms, bumped to 1s for rapid multi-edit bursts); `hasLoadedOnce` ref skips loading spinner on subsequent refreshes; `signedUrl` preserved across revision bumps after first load.

## 19. after_tool_call hook for built-in file tools (2026-04-02)

Player One's built-in `write` and `edit` tools bypass plugin tool handlers entirely. Files modified by these tools inside workspace directories did not trigger `workspace.files.updated` events, so the UI `FilePreviewPane` would not auto-refresh.

**Fix:** Added `after_tool_call` plugin hook that intercepts built-in tool completions. When the tool name is `write` or `edit` and `params.path` falls inside a known workspace directory, the hook emits `workspace.files.updated`. Uses a 30-second workspace list cache (`globalThis.__workspaceListCache`) to avoid repeated DB queries on every tool call.

## History

- 2026-02-23: Discovered during first deployment of team orchestration plugin to dev-host
- 2026-02-23: Added SSH heredoc gotcha (Windows PATH with parentheses)
- 2026-02-24: Added symlink invisibility and tool policy filtering gotchas
- 2026-02-25: Added submodule read-only rule and session key canonicalisation mismatch
- 2026-03-01: Canonicalisation details confirmed via E2E testing
- 2026-03-10: Added agent config strict schema rejection and tool profile allowlist gotchas
- 2026-03-11: Corrected pluginData fix -- pluginData itself is also rejected; must use plugin-state.json
- 2026-03-11: Added ensureCoreAgents restart-kills-callbacks gotcha (discovered during profile hydration)
- 2026-03-15: Added process.exit() prohibition and config-reload-plan.ts restart mechanism details
- 2026-03-24: Added plugin-sdk resolution symlink requirement and chrome driver config validation gotchas (discovered during v2026.3.23-2 upgrade)
- 2026-03-26: Added native skills prompt leak and maxSkillsInPrompt suppression fix
- 2026-03-31: Added plugin method scope fallback gotcha and auth-scope lesson
- 2026-04-02: Added 4x plugin loading gotcha (globalThis singleton guard fix)
- 2026-04-02: Added workspace_write_file missing event emit gotcha
- 2026-04-02: Added after_tool_call hook for built-in file tools gotcha; debounce bumped to 1s
- 2026-05-14: Added strict agent config shape gotcha after a malformed auto-provisioned mediator agent caused gateway startup rejection.
- 2026-06-10: Updated plugin method scope gotcha: fallback is now
  `operator.write`, and plugins still cannot declare read-only RPCs.
