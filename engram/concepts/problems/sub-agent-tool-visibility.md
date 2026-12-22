---
created: 2026-02-24
updated: 2026-02-24
---
# Sub-agent Plugin Tool Visibility

Developer sub-agents (e.g. `feature-dev_developer`) could not call `task_complete`/`task_fail`. The plugin tools were invisible to non-coordinator agents. This was the core reason the team orchestration system did not work end-to-end -- tasks stalled because sub-agents could not signal completion.

## Root cause chain (three layers)

### 1. Plugin discovery is workspace-scoped

`discoverOpenClawPlugins()` in `runtime/src/plugins/discovery.ts` searches three locations: (a) workspace-local `{workspaceDir}/.openclaw/extensions/`, (b) global `~/.openclaw/extensions/`, (c) bundled. The plugin lived only in the main agent's workspace. Sub-agents with different workspaces (e.g. `~/.openclaw/workspaces/workflows/feature-dev/agents/developer`) never found it.

### 2. Symlinks invisible to Node.js readdirSync

`fs.readdirSync` with `withFileTypes: true` returns `Dirent` objects. `Dirent.isDirectory()` returns `false` for symlinks. The discovery code at line 379 checks `!entry.isDirectory()` and skips symlinked directories. A symlink from `~/.openclaw/extensions/team-orchestration` to the plugin source was silently ignored.

### 3. Tool policy pipeline filters

The `coding` profile has an explicit allowlist of 15 core tools. Plugin tools not in that list get filtered out. The config fix `tools.alsoAllow: ["group:plugins"]` addresses this, but only when plugins are actually discovered.

## Fixes applied

### Server (immediate)

- **Copied** (not symlinked) the plugin to `~/.openclaw/extensions/team-orchestration/` -- real directory visible to `readdirSync`
- **Added** `tools.alsoAllow: ["group:plugins"]` to global config in `~/.openclaw/openclaw.json`
- **Restarted** gateway

### Codebase (for next release)

- `runtime/src/agents/tool-policy-pipeline.ts` -- auto-include plugin tools in profile allow lists when `stripPluginOnlyAllowlist` is set
- `runtime/src/agents/tool-policy-pipeline.test.ts` -- two new test cases
- `runtime/src/plugins/discovery.ts` -- should resolve symlinks via `fs.statSync()` before checking `isFile()`/`isDirectory()` (not yet implemented)

## Key decisions

- **Copy not symlink** for global plugin distribution: Node.js Dirent does not follow symlinks
- **`group:plugins` in alsoAllow** at global config level: ensures all agents get plugin tools regardless of profile
- **Belt-and-braces completion**: sub-agents call `task_complete` themselves AND coordinator verifies via `team_status` after announcement

## Verification

- Single task: developer calls `task_complete` itself, coordinator detects, delivers final report
- Multi-task chaining: task 1 completes, coordinator detects, immediately delegates task 2, task 2 completes. Full pipeline in ~45 seconds
- Activity timeline confirms correct ordering

## History

- 2026-02-24: Diagnosed three-layer root cause; applied server fixes; wrote code fixes for next release
