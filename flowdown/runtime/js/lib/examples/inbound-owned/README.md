# Reference flow: inbound owned by the flow

Use this reference when a business has handed a whole address to a flow. The mailbox here is a bookings address: every mail that reaches it is a booking request or a mistake, and in both cases the flow is the only thing that should answer. A human agent replying alongside it would be wrong, so the flow owns the message.

## What `handling: "handle"` buys

The manifest's trigger row carries `"handling": "handle"`, a sibling of `filter`:

```json
{
  "type": "event",
  "eventType": "channel.message",
  "channel": "email",
  "handling": "handle",
  "filter": { "source": "channel", "channel": "email", "accountId": "bookings", "messageType": "text" }
}
```

The flow runtime claims the message in its `inbound_claim` step, before anything is dispatched. What follows from that claim:

- No agent turn is made on the message.
- No per-sender chat is created for it.
- The flow alone answers, on the channel the mail arrived on.

The flow itself runs exactly as it would under `observe`. Claiming decides who else gets the message, not how the flow behaves.

The two values the field takes are `"observe"` and `"handle"`. `"observe"` is the default and is what every flow did before the field existed: the flow runs and the agent still gets its turn. See [`../message-triage/`](../message-triage/) for that shape. A build declaring anything else is refused when it is accepted, and it is named in the error; at dispatch an unrecognised value reads as `observe`, because a typo must never silence an agent on a running build.

## The filters come first

A claim is not admission. The account's own inbound filters run in the email adapter BEFORE any of this, and a mail they reject never reaches a flow at all, whatever its trigger says. Those filters are `allowFrom` (on From and Sender), `blockFrom` (on From, Sender and Reply-To), `requireDmarc`, `requireSpf`, `requireDkim`, `rejectAutoSubmitted`, `rejectNoReply`, `rejectBulk`, `rejectListUnsubscribe`, `requireSubject`, `blockSubject`, `blockBody`, `maxBodyKb`, `attachment` and `rateLimit`.

So the ownership this flow declares only ever applies to mail the account already admitted. The flow carries no sender allowlist of its own, on purpose: on an owned mailbox every admitted mail is the flow's to answer, and the ones that turn out not to be bookings get an answer saying so.

## This is not the "nobody should see it" case

An account whose mail should reach neither a flow nor an agent is the `inbound.unclaimed: "none"` case, not this one. That setting lives on the channel account, not on a trigger row, and it decides what happens to a message NO flow claimed: `"agent"` is the default and makes the usual agent turn, `"none"` makes no agent turn and no chat. Observers still run under either. Use `handle` when a flow should own the message; use `inbound.unclaimed: "none"` when nothing should pick it up.

## Shape

1. `normaliseInbound` reads the claimed message.
2. A message-id ledger keeps a redelivery from being answered twice. The claim is per message, not per run, so a redelivered mail is claimed again.
3. `AgentConversation` reads the mail as a booking request or not, and summarises it.
4. `HumanConversation` replies down the channel the mail arrived on. Nothing routes to an operator chat, because a claimed message never opens one.
5. An unusable read is refused with a code rather than guessed at, because no second reader is coming.

## Files

| File | Purpose |
|---|---|
| `artifact.mjs` | One-wake orchestration: read, dedupe, reply, mark |
| `business-logic.mjs` | Pure dedupe, validation, reference and reply-formatting rules |
| `business-logic.test.mjs` | Unit tests for those rules, fast, no mocks |
| `scenarios.test.mjs` | Booking, non-booking, unusable read and redelivery behaviour |
| `manifest.json` | The claiming trigger row and two trigger-shaped acceptance inputs |
| `bindings*.json` | Operator-tunable prompt, subjects and timeout |

## Run

```text
node business-logic.test.mjs
node scenarios.test.mjs
```

Both commands must exit zero.
