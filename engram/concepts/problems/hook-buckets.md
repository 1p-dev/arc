---
created: 2026-04-13
updated: 2026-09-06
---

# Hook registration buckets: only `api.on` dispatches

## The footgun

Player One's runtime extension registry has **two separate hook registries**:

- `registry.hooks` — populated by `api.registerHook(name, handler, opts)`. Requires `opts.name`. Tracked for metadata, admin surfaces, and internal-hook integration.
- `registry.typedHooks` — populated by `api.on(hookName, handler, opts?)`. Takes an optional `priority`. **This is the bucket every dispatcher actually reads from.**

All hook runners (`runInboundClaim`, `runInboundClaimForPluginOutcome`,
`runMessageReceived`, `runVoidHook`, `runModifyingHook`, etc.) call
`getHooksForName()` in `runtime/src/plugins/hooks.ts`, which reads
`registry.typedHooks` (plus core hooks). `registry.hooks` is never consulted by
dispatch.

If you register via `api.registerHook` instead of `api.on`, the hook appears in logs as "registered" (you'll even see it counted in `hook runner initialized with N registered hooks, M typed hooks`) but **nothing will ever call it**.

## Symptoms when you get it wrong

- Extension-owned conversation bindings get created successfully on outbound,
  but replies surface Player One's fallback text. That happens when
  `runInboundClaimForPluginOutcome` returns `no_handler` because the registry
  has the extension but no typed `inbound_claim` hook.
- `message_received`, `before_prompt_build`, `after_tool_call`, etc. all silently no-op for the same reason.
- No error is logged at registration time. `api.registerHook` accepts the call and records it; the drift is invisible until you go looking.

## Diagnostic signals

Gateway log on startup:

```
hook runner initialized with N registered hooks, M typed hooks
```

`N` is the `registerHook` bucket; `M` is the `on` bucket. If your hook is in `N` but not reflected in `M`, it won't fire.

## The fix

Use `api.on(hookName, handler, { priority? })` for anything you want to actually run. Drop the `name` field -- typed hooks don't use it. Priority still works.

```typescript
// Wrong -- goes into registry.hooks, never fires:
api.registerHook("inbound_claim", handler, { name: "my-hook", priority: 100 });

// Right -- goes into registry.typedHooks, actually fires:
api.on("inbound_claim", handler, { priority: 100 });
```

## When to use `registerHook` at all

Use `registerHook` only for metadata-only registrations that reference an
external handler file (via `opts.entry` pointing at a `HookEntry`), or when
integrating with the HOOK.md discovery system. Plain extension handlers should
always use `api.on`.

## History

- 2026-04-13: discovered the hard way after ~6 hours of failed operator-channel reply routing tests. The `api.registerHook` path looked correct (we even named the hook after seeing a "missing name" warning) but `getHooksForName` never found us. Fix changed both `inbound_claim` and `message_received` to `api.on` and the whole operator-channel return path worked end-to-end first try.
