> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Email sender trust: the daily notice is removed, unverified mail stays a pass-through (2026-10-03)

Lane `{nb286}` for orchestrator `{a80}`, branch `lane/nb286b` from `lane/rc-286`.

## The ruling, and the two it replaced

The operator first asked for unverified mail claiming an allowlisted or owner address to be logged and dropped, then for a per-account setting (`drop` or `deliver`), and finally ruled: pass it through with its flag and let the receiving agent or flow decide. Only the final ruling shipped. The drop variant was built and tested but never committed; its patch is kept at `.local/nb286/drop-variant-unpushed.patch` (the pipeline rejecting such mail as a `security` reject, an owner check read from live config that failed closed, and the removal of `routing/unverified-peer.ts`, the reply redirect and the trust line). One design point from it, if a drop ever returns: `allowFrom: ["*"]` makes every sender "allowlisted" in `assessSenderTrust`, so a drop keyed on `trust.allowlisted` alone would drop every DMARC-failing stranger on an open inbox, which is `requireDmarc` by another name.

## What shipped

- `1511d6823`: the daily sender-trust notice (`deliverSenderTrustNotice`, its per-account day map, the `notifyDowngrade` and `now` options of `dispatchAcceptedEmail`) is gone. It was also the item-3 defect from the v0.3.285 shakedown: dropped and retried on every downgraded mail when the agent's main chat had never been opened. Notices already written stay in their chats.
- `43feb70ff`: `normaliseInbound` in `flowdown-runtime/inbound` returns `senderIdentityUnverified` (always a boolean), so a flow can branch on it without walking the payload, which acceptance refuses. The `channel-email` skill tells the agent the sender is unconfirmed, ignoring the mail is fine, and it must never reply as if to the owner. The email flow compiler skills show the field and a branch that skips such mail.

Unchanged: the `unverified:<address>` conversation on the claimed address's agent, the `Sender trust: unverified (<reason>)` line, no owner authority, `senderIdentityUnverified: true` on `channel.message`, and a pending ask never answered by such a mail.

## Where the flag travels

The flow dispatcher's `channel.message` event carries `senderIdentityUnverified` beside the other fields (`gateway/player-one-registrations/runtime/dispatcher.ts`); the operator channel's bridge carries it on `payload.message` (`channels/operator/setup.ts`). `normaliseInbound` reads both.

## Current retrieval

- an internal note
