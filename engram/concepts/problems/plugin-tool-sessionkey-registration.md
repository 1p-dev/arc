---
created: 2026-05-11
updated: 2026-05-11
---
# Plugin Tool Session Key Registration

Plugin tools that need `sessionKey`, `agentId`, or workspace context should capture those values at tool registration time. The per-call execute context does not reliably carry `sessionKey` for plugin tools.

## Working Pattern

```ts
api.registerTool((ctx: any) => createTaskClaimTool(ctx.agentId, ctx.sessionKey));
```

The factory closes over registration context. Execute may read per-call context as a fallback, but it should not depend on it.

## Broken Pattern

```ts
api.registerTool((_ctx: any) => createToolsPromoteTool());

async execute(_id, params, ctx) {
  const sessionKey = ctx?.sessionKey ?? "";
}
```

This produced `no_session` for `tools_promote`.

## Follow-up

Patch `skills_promote` if it still follows the broken execute-context-only pattern.

## History

- 2026-05-11: `tools_promote` fixed by capturing the session key at registration and using execute context only as fallback.
