---
name: flowdown-compiler-providers
description: How a Flowdown Node provider compile differs from a flow compile (reads PROVIDER.md not FLOW.md, emits provider.mjs that pushes flow.events.emit instead of rt.result, no ask/await loop, no agent calls), plus the per-channel reference doc index for channel-targeted flows (email envelope shape, trigger filters, outbound options). Load when the source is a PROVIDER.md OR the flow's trigger targets a specific channel kind.
color: indigo
emoji: "🔌"
disable-model-invocation: true
metadata:
  player-one:
    emoji: "🔌"
---

# Flowdown Compiler — Provider compiles and per-channel reference

## Provider compiles

Same rules as flow compiles with these differences:

- Read `PROVIDER.md` and `provider-notes.md` (instead of `FLOW.md`
  and `compilation-notes.md`)
- Write `provider.mjs` only if the kind needs one (`webhook`, `poller`,
  `imap`, `listener`; `cron` and most `channel-message` don't)
- Manifest has no `triggerSubscriptions`; add a `providerEventTypes`
  array of what the provider may emit
- Emit via `flowdown rpc flow.events.emit --json '{...}'`, not
  `rt.result`
- Provider artifacts don't suspend on operator input — they don't use
  the v4 ask/await loop. They run, emit events, exit. The dispatcher
  handles delivery to subscribed flows.
- Provider tokens can't call `rt.ask_*` or `rt.notify_*`; no agent
  calls in provider artifacts

## Per-channel reference docs

When the operator's flow targets a specific channel, read the matching
reference doc before writing the artifact — it documents the message
envelope shape, available trigger filters, outbound options, gotchas,
and a known-good manifest skeleton for that channel.

| Channel  | Doc                                  |
|----------|--------------------------------------|
| Email    | `references/channels/email.md` (inside `flowdown-compiler-node`'s install dir) |

(More channel docs land here as they're documented. If the operator's flow targets a channel not listed, fall back to the closest v5 reference flow under the runtime's `lib/examples/` — see `runtime/assets/flowdown/runtime/js/lib/CATALOGUE.md` — and adapt the channel specifics.)
