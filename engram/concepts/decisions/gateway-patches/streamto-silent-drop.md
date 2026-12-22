# streamto-silent-drop

- **Source**: `src/agents/tools/sessions-spawn-tool.ts`
- **Was**: `gateway-streamto-silent-drop.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Replaces the hard error in `sessions_spawn` when `streamTo` is used with a non-ACP runtime, with a silent drop that lets the spawn proceed normally.

## Why

The tool schema exposes `streamTo` as an optional parameter. Coordinator LLMs set `streamTo: "parent"` without specifying `runtime: "acp"`. The default runtime is `"subagent"`, which triggers a hard error that kills the entire task delegation. The fix silently ignores `streamTo` for non-ACP runtimes.

## What it patches

Dist files containing `sessions_spawn` tool code (typically `agents/tools/sessions-spawn-tool*.js` or bundled equivalents). Replaces the if-block that returns an error with a variable reassignment that drops streamTo for non-ACP runtimes.

## Idempotent

Yes. Checks for sentinel comment.

## Remove when

Upstream openclaw silently drops `streamTo` for non-ACP runtimes instead of erroring, or removes `streamTo` from the tool schema for non-ACP callers.
